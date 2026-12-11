/**
 * Pure detector of "a question and its answer from different voices were merged into one block" (자문자답처럼 보이는
 * 블록). Regex prefilter only: it proposes cut positions (piece indices of `splitPieces`) and where the speakers around
 * a block are; the light model (src/llm/qaSplit.ts) decides.
 */
import type { Utterance } from '../types';
import { splitPieces } from './splitBlock';

export const QA_SPLIT = { contextBlocks: 2, contextSec: 180, contextChars: 160, maxPiecesSent: 40, minAnswerLetters: 4 } as const;

export interface QaCut {
  /** Piece index where the other voice starts (1..n-1). */
  at: number;
  strength: 'strong' | 'weak';
  /** The reply that follows is a bare back-channel at the end of the block ("네."): never to be pre-checked. */
  short?: true;
  /** Stable ids of the rules that fired (never renamed across releases; see QA_RULES). */
  rules: string[];
  /** Observations worth tuning on: 'vocative', 'line-boundary', 'answer-only-short', 'rhetorical-guard-near'. */
  flags: string[];
  /** Characters of the question piece / of the answer part (up to the end of the block). */
  qChars: number;
}

/** Stable rule ids. Keep the ids when a regex changes; add new ids for new rules. */
export const QA_RULES = {
  qMark: 'q-mark',
  qWeakEnding: 'q-weak-ending',
  aStrong: 'a-strong',
  aWeak: 'a-weak',
} as const;

const TRAIL = /["'”’)\]]+$/;
const Q_WEAK = /(까요|나요|가요|습니까|을까|ㄹ까|는지요|건가요|인가요|맞죠|그렇죠|아닌가요|어때요|있어요\?|없어요\?)[.…~]*$/;
const A_STRONG = /^(?:(?:아|어|음)\s*)?(네|예|넵|넹|아니요|아뇨|아니오|맞아요|맞습니다|그렇죠|그렇습니다|그럼요|글쎄요|아직요?|물론이죠)(?=[\s,.!?…~]|$)/;
const A_WEAK = /^(?:(?:아|어|음)\s*)?(?:저는|제가|저희는|그건|그거는|그게|아마|일단|지금은)(?=[\s,]|$)/;
const VOCATIVE = /[가-힣]{1,4}\s?(?:님|씨)(?:[,\s]|$)/;
const RHETORICAL = /왜냐(?:하면)?\??$|[가-힣]냐\??$|는가\??$|(?:이유|문제|핵심|결론|포인트)는\s*(?:뭐|무엇)/;
const QUOTE = /["“”‘’「」『』]/;
const REPORTED = /^(?:라고|이라고|하고|냐고|라는|하는데|하더라|하시더라|하길래)/;
const YES_NO = new Set(['네', '예', '아니요', '아뇨']);

const letters = (s: string): number => (s.match(/\p{L}/gu) ?? []).length;

/** Candidate cuts of one block's text: piece i = question, piece i+1 = answer, the cut is i+1. Ascending, no duplicates. */
export function findQaCuts(text: string): QaCut[] {
  const pieces = splitPieces(text);
  const cuts: QaCut[] = [];
  for (let i = 0; i + 1 < pieces.length; i++) {
    const raw = pieces[i].text.trim();
    const q = raw.replace(TRAIL, '');
    const a = pieces[i + 1].text.trim();
    const qStrong = /\?$/.test(q);
    const qWeak = !qStrong && Q_WEAK.test(q);
    if (!qStrong && !qWeak) continue;
    const aS = A_STRONG.exec(a);
    const aStrong = aS !== null;
    const aWeak = !aStrong && A_WEAK.test(a);
    if (!aStrong && !aWeak) continue;
    if (!qStrong && !aStrong) continue; // weak + weak
    if (QUOTE.test(raw)) continue;
    if (REPORTED.test(a)) continue;
    if (RHETORICAL.test(q) && !(aS && YES_NO.has(aS[1]))) continue;
    const flags: string[] = [];
    if (RHETORICAL.test(q)) flags.push('rhetorical-guard-near');
    let strong = qStrong && aStrong;
    if (!strong && aStrong && VOCATIVE.test(q)) {
      strong = true;
      flags.push('vocative');
    }
    if (!strong && aStrong && pieces[i].line !== pieces[i + 1].line) {
      strong = true;
      flags.push('line-boundary');
    }
    cuts.push({
      at: i + 1,
      strength: strong ? 'strong' : 'weak',
      rules: [qStrong ? QA_RULES.qMark : QA_RULES.qWeakEnding, aStrong ? QA_RULES.aStrong : QA_RULES.aWeak],
      flags,
      qChars: Array.from(raw).length,
    });
  }
  const last = cuts[cuts.length - 1];
  if (last) {
    const tail = pieces.slice(last.at).map((p) => p.text).join(' ');
    if (letters(tail) < QA_SPLIT.minAnswerLetters) {
      last.strength = 'weak';
      last.short = true;
      last.flags.push('answer-only-short');
    }
  }
  return cuts;
}

export interface QaCandidate {
  index: number;
  cuts: QaCut[];
}

/** Blocks (with a speaker) that have at least one candidate cut. */
export function findQaCandidates(utts: readonly Utterance[]): QaCandidate[] {
  const out: QaCandidate[] = [];
  utts.forEach((u, index) => {
    if (u.speaker === null || u.speaker.trim() === '') return;
    const cuts = findQaCuts(u.text);
    if (cuts.length > 0) out.push({ index, cuts });
  });
  return out;
}

/**
 * Stand-in tokens for the speakers around block `index` (up to `contextBlocks` blocks each side, within `contextSec`):
 * `tokens` maps S1, S2 … (order of first appearance, before then after) to the real speaker string; S0 is the block's
 * own speaker (not in the map). `prev` / `next` = nearest other speaker before / after.
 */
export function contextSpeakers(utts: readonly Utterance[], index: number): { tokens: Map<string, string>; prev: string | null; next: string | null } {
  const u = utts[index];
  const tokens = new Map<string, string>();
  let prev: string | null = null;
  let next: string | null = null;
  if (!u) return { tokens, prev, next };
  const seen = new Map<string, string>();
  const add = (sp: string | null): void => {
    if (sp === null || sp.trim() === '' || sp === u.speaker || seen.has(sp)) return;
    const t = `S${seen.size + 1}`;
    seen.set(sp, t);
    tokens.set(t, sp);
  };
  for (let k = QA_SPLIT.contextBlocks; k >= 1; k--) {
    const c = utts[index - k];
    if (!c || u.startSec - c.startSec > QA_SPLIT.contextSec) continue;
    add(c.speaker);
    if (k <= QA_SPLIT.contextBlocks && c.speaker && c.speaker !== u.speaker) prev = c.speaker; // nearest wins (k descending)
  }
  for (let k = 1; k <= QA_SPLIT.contextBlocks; k++) {
    const c = utts[index + k];
    if (!c || c.startSec - u.startSec > QA_SPLIT.contextSec) continue;
    add(c.speaker);
    if (next === null && c.speaker && c.speaker !== u.speaker) next = c.speaker;
  }
  return { tokens, prev, next };
}

/** Speaker for an unknown token: both neighbours equal -> it; else previous ?? next ?? null (a fresh generic label). */
export function fallbackSpeaker(prev: string | null, next: string | null): string | null {
  if (prev !== null && prev === next) return prev;
  return prev ?? next ?? null;
}
