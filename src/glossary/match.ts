/** Deterministic term matcher: "wrong -> right" with Korean-aware boundaries and particle handling. */
import type { ParsedGlossary } from './model';
import { termKey, validateVariantShape } from './model';
import type { TermRule } from './rule';

export type TextKind = 'plain' | 'markdown';

export interface CompiledRules {
  readonly rules: readonly TermRule[];
}

/** Particles and endings that may follow a Korean noun. */
export const PARTICLE_SUFFIXES: readonly string[] = (
  '에서부터 으로부터 로부터 에게서 한테서 이라고 라고 이라는 라는 이라도 라도 이라서 라서 이에요 예요 입니다 이었다 였다 이지만 지만 ' +
  '이랑 랑 이나 나 이든 든 이란 란 이며 며 이고 고 이면 면 이야 야 이다 다 인데 인 이지 지 요 에서 에게 께서 한테 으로서 로서 ' +
  '으로써 로써 으로 로 보다 처럼 같이 마다 조차 마저 밖에 까지 부터 하고 은 는 이 가 을 를 의 에 께 와 과 도 만 들 님 씨 쯤 등 ' +
  '하는 하면 해서 했다 했고 했던 해요 합니다 하 한 할 함 해 했 된 될 되는 됐'
).split(/\s+/);

const TOKENS_LONGEST_FIRST: readonly string[] = [...PARTICLE_SUFFIXES].sort((a, b) => b.length - a.length);

const PARTICLE_PAIRS: Record<string, { withFinal: string; without: string; rieulLikeNone?: boolean }> = {
  은: { withFinal: '은', without: '는' },
  는: { withFinal: '은', without: '는' },
  이: { withFinal: '이', without: '가' },
  가: { withFinal: '이', without: '가' },
  을: { withFinal: '을', without: '를' },
  를: { withFinal: '을', without: '를' },
  과: { withFinal: '과', without: '와' },
  와: { withFinal: '과', without: '와' },
  이랑: { withFinal: '이랑', without: '랑' },
  랑: { withFinal: '이랑', without: '랑' },
  으로: { withFinal: '으로', without: '로', rieulLikeNone: true },
  로: { withFinal: '으로', without: '로', rieulLikeNone: true },
};

const HANGUL_RE = /\p{Script=Hangul}/u;
const ALNUM_ASCII_RE = /[A-Za-z0-9]/;
const LETTER_OR_NUMBER_RE = /[\p{L}\p{N}]/u;

function lastCodePoint(s: string): string {
  const a = Array.from(s);
  return a.length === 0 ? '' : a[a.length - 1];
}
function firstCodePoint(s: string, at = 0): string {
  const cp = s.codePointAt(at);
  return cp === undefined ? '' : String.fromCodePoint(cp);
}
function charBefore(t: string, p: number): string {
  if (p <= 0) return '';
  const lo = t.charCodeAt(p - 1);
  if (lo >= 0xdc00 && lo <= 0xdfff && p >= 2) return t.slice(p - 2, p);
  return t[p - 1];
}
function isLetterOrNumber(c: string): boolean {
  return c !== '' && LETTER_OR_NUMBER_RE.test(c);
}
function isHangul(c: string): boolean {
  return c !== '' && HANGUL_RE.test(c);
}
function isAscii(c: string): boolean {
  return c !== '' && ALNUM_ASCII_RE.test(c);
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\\/-]/g, '\\$&');
}

interface Compiled extends CompiledRules {
  readonly rules: readonly TermRule[];
  readonly sticky: RegExp[];
  readonly global: RegExp[];
  readonly scan: RegExp | null;
  /** Where `wrong` sits inside `right` (for the "already right" check). */
  readonly inside: Inside[][];
}

/** One place `wrong` occurs inside `right`: the text around it, as matchers (null when that side is empty). */
interface Inside {
  readonly o: number;
  /** True when `right` is only `wrong` in other case or spacing: the exact bytes must be there. */
  readonly exact: boolean;
  readonly pre: RegExp | null;
  readonly preLen: number;
  readonly post: RegExp | null;
}

const UNSAFE_RIGHT_RE = /<!--|-->|\^|`|[\r\n]/;

function patternFor(wrong: string): string {
  return wrong
    .split(/\s+/)
    .map((part) => escapeRe(part))
    .join('[^\\S\\r\\n]*');
}

export function compileRules(rules: TermRule[]): CompiledRules {
  const seen = new Set<string>();
  const kept: TermRule[] = [];
  for (const r of rules) {
    const wrong = r.wrong.normalize('NFC').trim();
    const right = r.right.normalize('NFC').trim();
    if (right === '' || wrong === '') continue;
    // a right form that would break a managed block or a reference never goes into a note
    if (UNSAFE_RIGHT_RE.test(right)) continue;
    // a rule that only changes case or spacing (r2p -> R2P) is allowed; an identical pair is not
    if (wrong === right || validateVariantShape(wrong) !== null) continue;
    const k = termKey(wrong);
    if (seen.has(k)) continue;
    seen.add(k);
    kept.push({ wrong, right });
  }
  kept.sort((a, b) => Array.from(b.wrong).length - Array.from(a.wrong).length);
  const sticky = kept.map((r) => new RegExp(patternFor(r.wrong), 'iuy'));
  const global = kept.map((r) => new RegExp(patternFor(r.wrong), 'giu'));
  const scan = kept.length > 0 ? new RegExp(kept.map((r) => patternFor(r.wrong)).join('|'), 'giu') : null;
  const inside = kept.map((r, i) => {
    const re = new RegExp(global[i].source, 'giu');
    const out: Inside[] = [];
    let m: RegExpExecArray | null;
    while ((m = re.exec(r.right)) !== null) {
      const preT = r.right.slice(0, m.index).trim();
      const postT = r.right.slice(m.index + m[0].length).trim();
      out.push({
        o: m.index,
        exact: preT === '' && postT === '',
        pre: preT === '' ? null : new RegExp(`(?:${patternFor(preT)})[^\\S\\r\\n]*$`, 'iu'),
        preLen: preT.length,
        post: postT === '' ? null : new RegExp(`[^\\S\\r\\n]*(?:${patternFor(postT)})`, 'iuy'),
      });
      re.lastIndex = m.index + 1;
    }
    return out;
  });
  const c: Compiled = { rules: kept, sticky, global, scan, inside };
  return c;
}

function spansFor(t: string, kind: TextKind): [number, number][] {
  const res: RegExp[] =
    kind === 'markdown'
      ? [
          /\[\[[^\]\n]*\]\]/g,
          /`[^`\n]*`/g,
          /<!--[\s\S]*?-->/g,
          /https?:\/\/\S+/g,
          /(?<![\p{L}\p{N}])\^[A-Za-z0-9-]+/gu,
          /(?:^|(?<=^[-*+] ))\*\*[^*\n]+\*\*:/gm,
        ]
      : [/https?:\/\/\S+/g];
  const out: [number, number][] = [];
  for (const re of res) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(t)) !== null) {
      if (m[0].length === 0) {
        re.lastIndex++;
        continue;
      }
      out.push([m.index, m.index + m[0].length]);
    }
  }
  return out;
}

/** Spell t.slice(pos, ...) by 1..3 particle tokens; returns the total length and the first token, or null. */
function matchParticles(t: string, pos: number): { len: number; first: string } | null {
  const endOk = (at: number): boolean => {
    if (at >= t.length) return true;
    const ch = t[at];
    return !isLetterOrNumber(ch) || isAscii(ch);
  };
  const walk = (at: number, depth: number, first: string | null): { len: number; first: string } | null => {
    if (depth > 3) return null;
    for (const tok of TOKENS_LONGEST_FIRST) {
      if (!t.startsWith(tok, at)) continue;
      const next = at + tok.length;
      const f = first ?? tok;
      if (endOk(next)) return { len: next - pos, first: f };
      const deeper = walk(next, depth + 1, f);
      if (deeper) return deeper;
    }
    return null;
  };
  return walk(pos, 1, null);
}

function rightBoundary(t: string, e: number, wrong: string): { ok: boolean; particle: { len: number; first: string } | null } {
  if (e >= t.length) return { ok: true, particle: null };
  const n = firstCodePoint(t, e);
  if (!isLetterOrNumber(n)) return { ok: true, particle: null };
  const last = lastCodePoint(wrong);
  if (isAscii(last)) return { ok: !isAscii(n), particle: null };
  if (isHangul(last)) {
    if (isAscii(n)) return { ok: true, particle: null };
    if (isHangul(n)) {
      const p = matchParticles(t, e);
      return { ok: p !== null, particle: p };
    }
    return { ok: false, particle: null };
  }
  return { ok: false, particle: null };
}

function leftBoundary(t: string, p: number, wrong: string): boolean {
  if (p === 0) return true;
  const c = charBefore(t, p);
  if (!isLetterOrNumber(c)) return true;
  const first = firstCodePoint(wrong);
  if (isHangul(c) && isAscii(first)) return true;
  if (isAscii(c) && isHangul(first)) return true;
  return false;
}

function allomorph(particle: string, right: string): string {
  const pair = PARTICLE_PAIRS[particle];
  if (!pair) return particle;
  const last = lastCodePoint(right);
  if (!isHangul(last)) return particle;
  const code = last.codePointAt(0) as number;
  if (code < 0xac00 || code > 0xd7a3) return particle;
  const fin = (code - 0xac00) % 28;
  if (pair.rieulLikeNone) return fin === 0 || fin === 8 ? pair.without : pair.withFinal;
  return fin === 0 ? pair.without : pair.withFinal;
}

function overlaps(spans: [number, number][], a: number, b: number): boolean {
  for (const [s, e] of spans) if (a < e && b > s) return true;
  return false;
}

export function replaceTerms(text: string, c: CompiledRules, kind: TextKind): { text: string; count: number; perRule: number[] } {
  const comp = c as Compiled;
  const perRule = comp.rules.map(() => 0);
  if (!comp.scan || text === '') return { text, count: 0, perRule };
  const t = text.normalize('NFC');
  const spans = spansFor(t, kind);
  const scan = new RegExp(comp.scan.source, 'giu');
  let out = '';
  let copied = 0; // t[0..copied) is already in out
  let count = 0;
  let pos = 0;
  while (pos <= t.length) {
    scan.lastIndex = pos;
    const hit = scan.exec(t);
    if (!hit) break;
    const p = hit.index;
    let applied = false;
    for (let i = 0; i < comp.rules.length; i++) {
      const rule = comp.rules[i];
      const st = comp.sticky[i];
      st.lastIndex = p;
      const m = st.exec(t);
      if (!m || m[0].length === 0) continue;
      const e = p + m[0].length;
      if (!leftBoundary(t, p, rule.wrong)) continue;
      const rb = rightBoundary(t, e, rule.wrong);
      if (!rb.ok) continue;
      // already right?
      let already = false;
      for (const ins of comp.inside[i]) {
        if (ins.exact) {
          if (p - ins.o >= 0 && t.slice(p - ins.o, p - ins.o + rule.right.length) === rule.right) already = true;
        } else {
          let ok = true;
          if (ins.pre) ok = ins.pre.test(t.slice(Math.max(0, p - ins.preLen * 4 - 40), p));
          if (ok && ins.post) {
            ins.post.lastIndex = e;
            ok = ins.post.test(t);
          }
          already = ok;
        }
        if (already) break;
      }
      if (already) continue;
      if (spans.length > 0 && overlaps(spans, p, e)) continue;
      let replacement = rule.right;
      let end = e;
      if (rb.particle && PARTICLE_PAIRS[rb.particle.first] !== undefined) {
        const swapped = allomorph(rb.particle.first, rule.right);
        if (swapped !== rb.particle.first || isHangul(lastCodePoint(rule.right))) {
          replacement += swapped;
          end = e + rb.particle.first.length;
        }
      }
      out += t.slice(copied, p) + replacement;
      copied = end;
      count++;
      perRule[i]++;
      pos = end;
      applied = true;
      break;
    }
    if (!applied) pos = p + 1;
  }
  if (count === 0) return { text, count: 0, perRule };
  out += t.slice(copied);
  return { text: out, count, perRule };
}

export function countTerms(text: string, c: CompiledRules, kind: TextKind): number[] {
  return replaceTerms(text, c, kind).perRule;
}

const TRIM_CHARS = new Set(Array.from('.,!?…"\'“”‘’()'));

export function stripParticle(token: string): string {
  const cps = Array.from(token);
  let a = 0;
  let b = cps.length;
  while (a < b && TRIM_CHARS.has(cps[a])) a++;
  while (b > a && TRIM_CHARS.has(cps[b - 1])) b--;
  const core = cps.slice(a, b).join('');
  if (!isHangul(lastCodePoint(core))) return core;
  const arr = Array.from(core);
  // longest suffix of 1..2 particle tokens that leaves at least 2 code points
  for (let start = 2; start < arr.length; start++) {
    const suffix = arr.slice(start).join('');
    if (spelledBy(suffix, 2)) return arr.slice(0, start).join('');
  }
  return core;
}

function spelledBy(s: string, maxTokens: number): boolean {
  if (s === '') return true;
  if (maxTokens === 0) return false;
  for (const tok of TOKENS_LONGEST_FIRST) {
    if (s.startsWith(tok) && spelledBy(s.slice(tok.length), maxTokens - 1)) return true;
  }
  return false;
}

export function rulesFromGlossary(g: ParsedGlossary): TermRule[] {
  const termKeys = new Set(g.entries.map((e) => termKey(e.term)));
  const claimed = new Set<string>();
  const out: TermRule[] = [];
  for (const e of g.entries) {
    const own = termKey(e.term);
    for (const v of e.variants) {
      const k = termKey(v);
      if (k === own) continue;
      if (termKeys.has(k)) continue; // a variant equal to another term
      if (claimed.has(k)) continue; // a variant under two terms keeps its first entry
      claimed.add(k);
      out.push({ wrong: v, right: e.term });
    }
  }
  return out;
}
