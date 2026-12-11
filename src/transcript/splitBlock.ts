/** Pure helpers of "나누기": cut a transcript block into tappable pieces, group them into parts, interpolate part starts. */

export const SPLIT_BLOCK = {
  /** A piece longer than this (no sentence breaks inside) is cut into whitespace chunks. */
  longPiece: 80,
  /** Target size of such a chunk. */
  chunkChars: 40,
  /** Seconds per character used for the last block when its end is unknown. */
  secPerChar: 0.2,
} as const;

export interface Piece {
  /** Index of the text line of the block this piece came from. */
  line: number;
  text: string;
}

const ENDER = /[.?!…。]+["'”’)\]]*$/;
const KO_ENDING = /[가-힣][다요죠까네]$/;

/** Tokens (split at whitespace) -> sentences: a token ending in . ? ! … or a Korean ending closes a sentence. */
function sentences(line: string): string[] {
  const tokens = line.split(/\s+/).filter((t) => t !== '');
  const out: string[] = [];
  let cur: string[] = [];
  for (const tok of tokens) {
    cur.push(tok);
    if (ENDER.test(tok) || KO_ENDING.test(tok)) {
      out.push(cur.join(' '));
      cur = [];
    }
  }
  if (cur.length > 0) out.push(cur.join(' '));
  return out;
}

/** Whitespace chunks of about `chunkChars`; a token with no whitespace longer than that is cut hard. */
function chunks(text: string): string[] {
  const out: string[] = [];
  let cur = '';
  const push = (): void => {
    if (cur !== '') out.push(cur);
    cur = '';
  };
  for (const tok of text.split(/\s+/).filter((t) => t !== '')) {
    const chars = Array.from(tok);
    if (chars.length > SPLIT_BLOCK.chunkChars * 2) {
      push();
      for (let i = 0; i < chars.length; i += SPLIT_BLOCK.chunkChars) out.push(chars.slice(i, i + SPLIT_BLOCK.chunkChars).join(''));
      continue;
    }
    cur = cur === '' ? tok : `${cur} ${tok}`;
    if (Array.from(cur).length >= SPLIT_BLOCK.chunkChars) push();
  }
  push();
  return out;
}

/** The sentence-level pieces of a block's text (lines are separated by `\n`), in order. Never empty for non-blank text. */
export function splitPieces(text: string): Piece[] {
  const out: Piece[] = [];
  text.split(/\r?\n/).forEach((raw, line) => {
    if (raw.trim() === '') return;
    for (const s of sentences(raw)) {
      if (Array.from(s).length > SPLIT_BLOCK.longPiece) for (const c of chunks(s)) out.push({ line, text: c });
      else out.push({ line, text: s });
    }
  });
  return out;
}

/** Cuts are piece indices where a new part STARTS (1..n-1). Invalid/duplicate values are dropped. */
export function groupParts(pieces: readonly Piece[], cuts: readonly number[]): Piece[][] {
  const at = [...new Set(cuts.filter((c) => Number.isInteger(c) && c >= 1 && c < pieces.length))].sort((a, b) => a - b);
  const parts: Piece[][] = [];
  let from = 0;
  for (const c of [...at, pieces.length]) {
    parts.push(pieces.slice(from, c));
    from = c;
  }
  return parts;
}

/** Lines of a part: pieces of the same source line are joined with a space. */
export function partLines(part: readonly Piece[]): string[] {
  const out: string[] = [];
  let last = -1;
  for (const p of part) {
    if (p.line === last && out.length > 0) out[out.length - 1] += ` ${p.text}`;
    else out.push(p.text);
    last = p.line;
  }
  return out;
}

export function partChars(part: readonly Piece[]): number {
  return part.reduce((n, p) => n + Array.from(p.text).length, 0);
}

/**
 * Start seconds of the parts: the first keeps `startSec`; later parts are placed by character offset between `startSec`
 * and `endSec` (null = unknown: estimated from the text length), rounded to whole seconds and strictly increasing.
 * Returns null when the parts cannot fit strictly increasing starts inside the block (span shorter than parts - 1).
 */
export function interpolateStarts(startSec: number, endSec: number | null, chars: readonly number[]): number[] | null {
  const n = chars.length;
  const total = chars.reduce((a, b) => a + b, 0);
  const s0 = Math.floor(startSec);
  const end = endSec !== null && endSec > s0 ? endSec : s0 + Math.max(n, Math.ceil(total * SPLIT_BLOCK.secPerChar));
  if (Math.floor(end) - s0 < n - 1) return null;
  const out = [s0];
  let acc = 0;
  for (let i = 1; i < n; i++) {
    acc += chars[i - 1];
    const ideal = s0 + Math.round(((end - s0) * acc) / Math.max(1, total));
    // leave room for the parts still to come
    const max = Math.floor(end) - (n - 1 - i);
    out.push(Math.min(Math.max(ideal, out[i - 1] + 1), max));
  }
  return out;
}
