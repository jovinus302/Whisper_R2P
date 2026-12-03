/** Pure helpers of the "용어 고치기" modal. */
import { stripParticle } from '../../glossary/match';
import type { GlossaryCategory, GlossaryEntry } from '../../glossary/model';
import { normalizeForCompare, textSimilarity } from '../../vault/markdown';
import type { TermFixPreview } from '../../app/termFix';

export interface Token {
  text: string;
  start: number;
  end: number;
}

/** Whitespace-separated tokens with their offsets; punctuation stays attached. */
export function tokenize(text: string): Token[] {
  const out: Token[] = [];
  const re = /\S+/gu;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) out.push({ text: m[0], start: m.index, end: m.index + m[0].length });
  return out;
}

const LEAD_TRIM = /^[.,!?…"'“”‘’()]+/u;

/** Tokens a..b (either order) -> the exact substring, punctuation trimmed and the particle of the last token stripped. */
export function selectionFromTokens(text: string, tokens: Token[], a: number, b: number): string {
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  if (lo < 0 || hi >= tokens.length) return '';
  const last = tokens[hi];
  const head = text.slice(tokens[lo].start, last.start);
  const tail = stripParticle(last.text);
  return (head + tail).replace(LEAD_TRIM, '').trim();
}

const MAX_SUGGESTIONS = 6;
const MIN_SIMILARITY = 0.3;

/** Right-form candidates for a wrong spelling, best first (max 6, similarity >= 0.3). */
export function suggestTerms(
  wrong: string,
  entries: GlossaryEntry[],
  extra: { term: string; source: string }[],
): { term: string; source: string }[] {
  const wrongKey = normalizeForCompare(wrong);
  if (wrongKey === '') return [];
  const pool = [...entries.map((e) => ({ term: e.term, source: '용어집' })), ...extra];
  const seen = new Set<string>();
  const scored: { term: string; source: string; score: number; i: number }[] = [];
  pool.forEach((c, i) => {
    const key = normalizeForCompare(c.term);
    if (key === '' || seen.has(key) || key === wrongKey) return;
    const score = textSimilarity(wrong, c.term);
    if (score < MIN_SIMILARITY) return;
    seen.add(key);
    scored.push({ ...c, score, i });
  });
  scored.sort((x, y) => y.score - x.score || x.i - y.i);
  return scored.slice(0, MAX_SUGGESTIONS).map(({ term, source }) => ({ term, source }));
}

export function defaultCategory(right: string, people: string[]): GlossaryCategory | null {
  const key = normalizeForCompare(right);
  if (key !== '' && people.some((p) => normalizeForCompare(p) === key)) return '사람';
  if (/^[A-Z0-9]{2,6}$/.test(right.trim())) return '약어';
  return null;
}

export function previewSentence(p: TermFixPreview | null, scope: 'meeting' | 'remember', wrong: string, right: string): string {
  if (p === null) return '';
  if (p.total === 0) {
    return scope === 'remember' ? '이 회의에서는 고칠 곳이 없습니다. 용어집에만 기억합니다.' : '이 회의에서는 고칠 곳을 찾지 못했습니다.';
  }
  const parts: string[] = [];
  if (p.transcript > 0) parts.push(`전사 ${p.transcript}곳`);
  if (p.summary > 0) parts.push(`요약 ${p.summary}곳`);
  if (p.project > 0) parts.push(`프로젝트 노트 ${p.project}곳`);
  if (p.title !== null) parts.push('제목');
  const remember = scope === 'remember' ? ` 용어집에 ‘${wrong} → ${right}’를 기억해 앞으로의 전사에도 씁니다.` : '';
  return `이 회의에서 ${parts.join(', ')}을 고칩니다.${remember}`;
}
