/** Pure model of the vault meeting-kinds note (`R2P/00 Context/Meeting Kinds.md`): who reviews a meeting. */
import { normalizeForCompare } from '../vault/markdown';
import { sanitizeFileName, unwikilink } from '../vault/paths';
import { parseFrontmatter, patchFrontmatter } from '../vault/yaml';

export const KIND_UNSET = '미지정';
export const KINDS_SECTION = '유형'; // '## 유형'
export const MAX_KINDS = 12;

export interface MeetingKindDef {
  name: string;
  keywords: string[];
  /** Keywords written `제목: …` in the note: matched against the meeting title, never against people. */
  titleKeywords?: string[];
  fallback: boolean;
  note: string | null;
  /** 0-based line number in the note; -1 for the built-in defaults. */
  line: number;
}

export interface ParsedKinds {
  kinds: MeetingKindDef[];
  /** The vault owner's own names (frontmatter `me`); their titles never decide a kind. */
  me: string[];
  warnings: string[];
  /** The list was read from the note (false = built-in defaults). */
  fromNote: boolean;
}

export const DEFAULT_KINDS: readonly MeetingKindDef[] = [
  { name: '팀장 리뷰', keywords: ['팀장'], fallback: false, note: null, line: -1 },
  { name: '그룹장 리뷰', keywords: ['그룹장', '상무', '마스터'], fallback: false, note: null, line: -1 },
  { name: '파트장 리뷰', keywords: ['파트장'], fallback: false, note: null, line: -1 },
  { name: '내부회의', keywords: [], fallback: true, note: null, line: -1 },
];

const DEFAULT_LIST_LINES = ['- 팀장 리뷰 ← 팀장', '- 그룹장 리뷰 ← 그룹장, 상무, 마스터', '- 파트장 리뷰 ← 파트장', '- 내부회의 (기본)'];

export const KINDS_TEMPLATE = `---
type: meeting-kinds
me: []
---
# 회의 유형

R2P 플러그인이 회의를 "누가 리뷰하는 자리인지"로 나눌 때 씁니다. 위에 있는 유형이 먼저입니다.
한 줄에 유형 하나를 \`- 유형 이름 ← 직함, 직함 — 메모\` 형식으로 적습니다.
화자·참석자 이름에 ← 뒤의 직함(또는 사람 이름)이 있으면 그 유형이 됩니다. "(기본)"을 붙인 유형은
리뷰어 직함이 있는 사람이 아무도 없을 때 쓰입니다. 내 이름(Profile의 name과 위 me에 적은 이름)의
직함은 유형을 정하지 않습니다. 여기서 이름을 바꿔도 이미 저장된 회의의 유형은 바뀌지 않습니다.
"스크럼마스터"처럼 직함을 끝에 붙인 낱말도 그 직함으로 읽으니, 겹치면 직함 대신 사람 이름을 적어 주세요.

## ${KINDS_SECTION}

${DEFAULT_LIST_LINES.join('\n')}
`;

const LIST_RE = /^\s{0,3}[-*+]\s+(?:\[[ xX]\]\s+)?(.+?)\s*$/;
const CONFLICT_RE = /^(?:<{7}|={7}|>{7})/;
const HEADING_RE = /^#{1,6}\s+(.*?)\s*#*\s*$/;
const TITLE_PREFIX_RE = /^제목\s*[:：]\s*/u;
const FALLBACK_SRC = '[(（]\\s*기본\\s*[)）]';

function splitLines(text: string): string[] {
  return text.split(/\r?\n/);
}

function eolOf(text: string): string {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

function cleanKeyword(s: string): string {
  return unwikilink(s.replace(/\*\*/g, '').trim()).trim();
}

/** Index range [from, to) of the lines under `## 유형`; null when the heading is missing. */
function sectionRange(lines: string[]): { from: number; to: number } | null {
  let i = 0;
  if (lines[0]?.trim() === '---') {
    let j = 1;
    while (j < lines.length && lines[j].trim() !== '---') j++;
    if (j < lines.length) i = j + 1;
  }
  let fence: string | null = null;
  let start = -1;
  for (; i < lines.length; i++) {
    const t = lines[i].trim();
    if (fence !== null) {
      if (t.startsWith(fence)) fence = null;
      continue;
    }
    if (t.startsWith('```') || t.startsWith('~~~')) {
      fence = t.slice(0, 3);
      continue;
    }
    const m = HEADING_RE.exec(t);
    if (!m) continue;
    if (start >= 0) return { from: start, to: i };
    if (/^##\s/.test(t) && m[1].trim() === KINDS_SECTION) start = i + 1;
  }
  return start >= 0 ? { from: start, to: lines.length } : null;
}

export function parseKinds(text: string | null): ParsedKinds {
  const defaults = (): ParsedKinds => ({
    kinds: DEFAULT_KINDS.map((k) => ({ ...k, keywords: [...k.keywords] })),
    me: [],
    warnings: [],
    fromNote: false,
  });
  if (text === null) return defaults();
  const lines = splitLines(text);
  const warnings: string[] = [];

  const meRaw = parseFrontmatter(text).data['me'];
  const me = (Array.isArray(meRaw) ? meRaw : typeof meRaw === 'string' ? [meRaw] : [])
    .map((x) => unwikilink(String(x)).trim())
    .filter((x) => x !== '');

  const range = sectionRange(lines);
  if (!range) return { ...defaults(), me };

  if (lines.some((l) => CONFLICT_RE.test(l))) warnings.push('노트에 충돌 표시(<<<<<<< 등)가 있습니다. 읽을 수 있는 줄만 썼습니다.');

  const kinds: MeetingKindDef[] = [];
  const names = new Set<string>();
  let fallbackSeen = false;
  let fence: string | null = null;
  for (let i = range.from; i < range.to; i++) {
    const raw = lines[i];
    const t = raw.trim();
    if (fence !== null) {
      if (t.startsWith(fence)) fence = null;
      continue;
    }
    if (t.startsWith('```') || t.startsWith('~~~')) {
      fence = t.slice(0, 3);
      continue;
    }
    if (CONFLICT_RE.test(raw)) continue;
    const m = LIST_RE.exec(raw.replace(/\r$/, ''));
    if (!m) continue;
    let body = m[1];
    let note: string | null = null;
    const sep = /( — | -- )/.exec(body);
    if (sep) {
      const n = body.slice(sep.index + sep[1].length).trim();
      note = n === '' ? null : n;
      body = body.slice(0, sep.index);
    }
    const isFallback = new RegExp(FALLBACK_SRC).test(body);
    body = body.replace(new RegExp(FALLBACK_SRC, 'g'), ' ');
    let head = body;
    const keywords: string[] = [];
    const titleKeywords: string[] = [];
    const am = /(←|<-)/.exec(body);
    if (am) {
      head = body.slice(0, am.index);
      const seen = new Set<string>();
      for (const part of body.slice(am.index + am[1].length).split(/[,，、;]/)) {
        const trimmed = part.trim();
        const isTitle = TITLE_PREFIX_RE.test(trimmed);
        const v = cleanKeyword(isTitle ? trimmed.replace(TITLE_PREFIX_RE, '') : trimmed);
        if (v === '') continue;
        const k = (isTitle ? '제목:' : '') + normalizeForCompare(v);
        if (seen.has(k)) continue;
        seen.add(k);
        (isTitle ? titleKeywords : keywords).push(v);
      }
    }
    const name = sanitizeFileName(cleanKeyword(head), 30, '');
    if (name === '' || normalizeForCompare(name) === normalizeForCompare(KIND_UNSET)) {
      warnings.push(`${i + 1}번째 줄: 유형 이름이 비었거나 예약어(미지정)라 무시했습니다.`);
      continue;
    }
    const key = normalizeForCompare(name);
    if (names.has(key)) {
      warnings.push(`${i + 1}번째 줄: 이름이 같은 유형 ‘${name}’이 이미 있어 무시했습니다.`);
      continue;
    }
    if (kinds.length >= MAX_KINDS) {
      warnings.push(`유형은 ${MAX_KINDS}개까지만 씁니다. ${i + 1}번째 줄부터는 무시했습니다.`);
      break;
    }
    let fb = isFallback;
    if (fb && fallbackSeen) {
      warnings.push(`${i + 1}번째 줄: (기본) 유형이 둘 이상이라 첫 번째만 썼습니다.`);
      fb = false;
    }
    if (fb) fallbackSeen = true;
    names.add(key);
    kinds.push({ name, keywords, ...(titleKeywords.length > 0 ? { titleKeywords } : {}), fallback: fb, note, line: i });
  }
  return { kinds, me, warnings, fromNote: true };
}

export function renderKindLine(k: Pick<MeetingKindDef, 'name' | 'keywords' | 'fallback' | 'note'> & { titleKeywords?: string[] }): string {
  const kws = [...(k.titleKeywords ?? []).map((t) => `제목: ${t}`), ...k.keywords];
  return (
    '- ' +
    k.name +
    (kws.length > 0 ? ` ← ${kws.join(', ')}` : '') +
    (k.fallback ? ' (기본)' : '') +
    (k.note ? ` — ${k.note}` : '')
  );
}

/** Rewrites only the `## 유형` list and the `me` key; the other prose is kept (the template is used when there is no note). */
export function renderKindsNote(p: { kinds: MeetingKindDef[]; me: string[] }, prevText: string | null): string {
  const base = prevText ?? KINDS_TEMPLATE;
  const eol = eolOf(base);
  const lines = splitLines(base);
  const newLines = p.kinds.map(renderKindLine);
  const range = sectionRange(lines);
  let out: string[];
  if (!range) {
    out = [...lines];
    while (out.length > 0 && out[out.length - 1].trim() === '') out.pop();
    out.push('', `## ${KINDS_SECTION}`, '', ...newLines, '');
  } else {
    const kept: { i: number; line: string }[] = [];
    let firstList = -1;
    for (let i = range.from; i < range.to; i++) {
      if (LIST_RE.test(lines[i].replace(/\r$/, '')) && !CONFLICT_RE.test(lines[i])) {
        if (firstList < 0) firstList = i;
      } else kept.push({ i, line: lines[i] });
    }
    const before = lines.slice(0, range.from);
    const after = lines.slice(range.to);
    if (firstList < 0) {
      const body = kept.map((k) => k.line);
      while (body.length > 0 && body[body.length - 1].trim() === '') body.pop();
      const lead = body.length === 0 ? [''] : body;
      out = [...before, ...lead, ...newLines, ...(after.length > 0 ? [''] : []), ...after];
    } else {
      const head = kept.filter((k) => k.i < firstList).map((k) => k.line);
      const tail = kept.filter((k) => k.i > firstList).map((k) => k.line);
      out = [...before, ...head, ...newLines, ...tail, ...after];
    }
  }
  return patchFrontmatter(out.join(eol), [['me', p.me]]);
}

/**
 * Looks a kind up by a name the MODEL wrote: it may copy the list line ("1. 내부회의 (기본)") instead of the bare name,
 * so the list number and the (기본) marker are dropped before comparing. People-facing lookups stay strict.
 */
export function kindByModelName(kinds: readonly MeetingKindDef[], name: string): MeetingKindDef | null {
  const exact = kindByName(kinds, name);
  if (exact) return exact;
  const bare = name
    .trim()
    .replace(/^\d+\s*[.)]\s*/u, '')
    .replace(/\s*[(（]\s*기본\s*[)）]\s*$/u, '')
    .replace(/\s*[:：].*$/u, '');
  return bare === name.trim() ? null : kindByName(kinds, bare);
}

export function kindByName(kinds: readonly MeetingKindDef[], name: string): MeetingKindDef | null {
  const key = normalizeForCompare(name);
  if (key === '') return null;
  return kinds.find((k) => normalizeForCompare(k.name) === key) ?? null;
}

/** One line of the kinds list as shown to the model: person titles, and title/content keywords. */
export function kindPromptLine(k: MeetingKindDef, index: number): string {
  const parts: string[] = [];
  if (k.keywords.length > 0) parts.push(k.keywords.join(', '));
  const tk = k.titleKeywords ?? [];
  if (tk.length > 0) parts.push(`제목/내용에 ${tk.map((t) => `‘${t}’`).join(', ')} 가 나오면`);
  return `${index + 1}. ${k.name}${parts.length > 0 ? `: ${parts.join('; ')}` : ''}${k.fallback ? ' (기본)' : ''}`;
}
