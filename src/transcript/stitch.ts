import type { SegmentPlan, SegmentTranscript, Transcript, TranscriptGap, Utterance } from '../types';

/** NFC, lower-cased letters and digits only (case, spacing and punctuation ignored); used for fuzzy text comparison. */
export function normalizeText(s: string): string {
  return s.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function trigrams(s: string): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i + 3 <= s.length; i++) out.add(s.slice(i, i + 3));
  return out;
}

/** Fraction of the trigrams of `a` that occur in `b` (both already normalized). */
function trigramCoverage(a: string, b: string): number {
  const ta = trigrams(a);
  if (ta.size === 0) return 0;
  const tb = trigrams(b);
  let hit = 0;
  for (const g of ta) if (tb.has(g)) hit++;
  return hit / ta.size;
}

/**
 * Fraction of `a` that is found in `b` (0..1). Character trigrams, so small ASR wording differences still match.
 * Very short texts only count on exact containment.
 */
export function textCoverage(a: string, b: string): number {
  const na = normalizeText(a);
  const nb = normalizeText(b);
  if (na.length < 4) return 0;
  if (nb.includes(na)) return 1;
  if (na.length < 7) return 0;
  return trigramCoverage(na, nb);
}

/**
 * Length (in normalized chars) of the prefix of `cand` that is already present in `tail` (same speech, small ASR
 * wording differences allowed), or 0. Walks the character trigrams of `cand` from the start and stops at the first run
 * of 4 trigrams missing from the tail, so one substituted character does not end the match.
 */
export function prefixOverlap(cand: string, tail: string, minChars = 8): number {
  const c = normalizeText(cand);
  const t = normalizeText(tail);
  if (c.length < minChars) return c.length >= 4 && t.endsWith(c) ? c.length : 0;
  const tg = trigrams(t);
  let first = -1;
  let last = -1;
  let hits = 0;
  let miss = 0;
  for (let i = 0; i + 3 <= c.length; i++) {
    if (tg.has(c.slice(i, i + 3))) {
      if (first < 0) first = i;
      last = i;
      hits++;
      miss = 0;
    } else if (++miss >= 4 || (first < 0 && i >= 2)) {
      break;
    }
  }
  if (last < 0 || first > 2 || hits < 4) return 0;
  const len = last + 3;
  return len >= minChars ? len : 0;
}

/**
 * Finds where the very end of `tail` (what the previous segment transcribed last) occurs inside `cand`.
 * Returns the number of normalized chars of `cand` up to and including that anchor, or -1. Everything in `cand`
 * after the anchor is speech the previous segment never heard.
 */
export function anchorEnd(cand: string, tail: string, anchorChars = 10, minScore = 0.75): number {
  const c = normalizeText(cand);
  const t = normalizeText(tail);
  const L = Math.min(anchorChars, t.length);
  if (L < 8 || c.length < 6) return -1;
  const a = t.slice(-L);
  const ta = trigrams(a);
  let best = 0;
  let bestEnd = -1;
  for (let e = Math.min(c.length, L - 2); e <= c.length; e++) {
    const w = c.slice(Math.max(0, e - L - 3), e);
    let hit = 0;
    const tw = trigrams(w);
    for (const g of ta) if (tw.has(g)) hit++;
    const score = hit / ta.size;
    if (score > best) {
      best = score;
      bestEnd = e;
    }
  }
  return best >= minScore ? bestEnd : -1;
}

/**
 * Like `anchorEnd`, but tolerant of a garbled ending: the previous segment's last few words at the cut are often
 * wrong, so when the full 10-char anchor does not match, the anchor is moved back by 8, 16 and 24 characters.
 * Returns the end of the match (shifted forward by the amount backed off, capped at the candidate length), or -1.
 */
export function findAnchor(candText: string, tail: string): number {
  const t = normalizeText(tail);
  for (const back of [0, 8, 16, 24]) {
    if (t.length - back < 8) break;
    const e = anchorEnd(candText, t.slice(0, t.length - back));
    if (e >= 0) return Math.min(normalizeText(candText).length, e + back);
  }
  return -1;
}

/** Text after the first `n` letters/digits of `text` (leading punctuation/space trimmed). */
function textAfterNormalized(text: string, n: number): string {
  text = text.normalize('NFC'); // same composition as normalizeText, so the letter count lines up
  let count = 0;
  let i = 0;
  for (const ch of text) {
    if (count >= n) break;
    if (/[\p{L}\p{N}]/u.test(ch)) count++;
    i += ch.length;
  }
  return text.slice(i).replace(/^[^\p{L}\p{N}"'“‘(\[]+/u, '').trim();
}

/** An utterance whose estimated end is at most this far past the cut counts as wholly inside the repeated part. */
const WHOLLY_INSIDE_SLACK_SEC = 2;

/** Seconds past the planned end of a clip before an utterance timestamp counts as invalid. */
const OUT_OF_RANGE_SLACK_SEC = 5;

export interface StitchOptions {
  /** How many trailing characters of already-stitched text are compared with (default 300). */
  tailChars?: number;
}

function tailText(out: Utterance[], chars: number): string {
  let s = '';
  for (let i = out.length - 1; i >= 0 && s.length < chars; i--) s = `${out[i].text} ${s}`;
  return s.slice(-chars);
}

/**
 * Merges per-segment transcripts into one global-time transcript.
 *
 * Time: global = item.startSec - item.leadOverlapSec + local. The lead part of a segment (global start < item.startSec)
 * repeats the end of the previous segment, so it is trimmed at the cut. Because LLM timestamps are approximate and the
 * previous segment may have been cut in the middle of a turn, a text anchor is used: the last ~10 characters the
 * previous segment produced are searched (fuzzily) in the lead utterances of the next one.
 *  - Anchor found: the lead utterance is the same speech up to the cut; only what follows the anchor is appended
 *    (merged into the previous utterance when the speaker is the same). Everything after that point is new.
 *    The anchor search backs off over a garbled tail (see `findAnchor`).
 *  - No anchor and the utterance starts before the cut: dropped only when it lies wholly inside the repeated part
 *    (its estimated end, the next utterance's start, is at most 2 s past the cut) or is a rewording of the tail
 *    (trigram coverage >= 0.6). An utterance that runs past the cut is kept from the cut on: a repeated prefix is
 *    removed, otherwise the whole text is kept with its start moved to the cut.
 *  - An early post-cut utterance that merely repeats the tail (timestamp drifted late) is dropped.
 * If the previous segment is missing, nothing is trimmed (no duplicate to remove) and a gap is recorded.
 */
export function stitchTranscript(parts: SegmentTranscript[], plan: SegmentPlan, durationSec: number, opts: StitchOptions = {}): Transcript {
  const tailChars = opts.tailChars ?? 300;
  const byIndex = new Map<number, SegmentTranscript>();
  for (const p of parts) byIndex.set(p.index, p);
  const items = [...plan.items].sort((a, b) => a.index - b.index);

  const out: Utterance[] = [];
  const gaps: TranscriptGap[] = [];
  let prevHadPart = false;

  for (const item of items) {
    const part = byIndex.get(item.index);
    if (!part) {
      gaps.push({
        startSec: Math.max(0, item.startSec),
        endSec: Math.min(durationSec, item.endSec),
        reason: `segment ${item.index} has no transcript`,
      });
      prevHadPart = false;
      continue;
    }
    const offset = item.startSec - item.leadOverlapSec;
    const cut = item.startSec;
    const upper = Math.min(durationSec, item.endSec);
    let dedupe = prevHadPart && item.leadOverlapSec > 0 && out.length > 0;
    let lastInPart = -Infinity;
    // A timestamp far beyond the length of this clip is a model slip. When valid timestamps follow it, clamping it to the
    // end would drag all of them to the end too, so it inherits the previous start; a trailing one is clamped to the end.
    const localLen = item.endSec - offset;
    const bad = part.utterances.map((u) => u.startSec > localLen + OUT_OF_RANGE_SLACK_SEC);
    const validAfter: boolean[] = new Array(bad.length).fill(false);
    for (let i = bad.length - 2; i >= 0; i--) validAfter[i] = validAfter[i + 1] || !bad[i + 1];
    const starts: number[] = part.utterances.map((u, i) => {
      let start = bad[i] && validAfter[i] ? (Number.isFinite(lastInPart) ? lastInPart : offset) : offset + u.startSec;
      start = Math.min(Math.max(start, 0), Math.max(upper, 0));
      start = Math.max(start, lastInPart); // keep order inside the part when timestamps regress
      lastInPart = start;
      return start;
    });
    // Estimated end of each utterance: the next one's start (the last one runs to the end of the segment).
    const endEst = starts.map((_, i) => (i + 1 < starts.length ? starts[i + 1] : upper));

    for (let i = 0; i < part.utterances.length; i++) {
      const u = part.utterances[i];
      const start = starts[i];
      const cand: Utterance = { startSec: start, speaker: u.speaker, text: u.text };

      if (dedupe && start < cut + item.leadOverlapSec + 2) {
        const tail = tailText(out, tailChars);
        const e = findAnchor(cand.text, tail);
        if (e >= 0) {
          dedupe = false; // from here on everything is new speech
          const rest = textAfterNormalized(cand.text, e);
          if (normalizeText(rest).length < 4) continue;
          const last = out[out.length - 1];
          if (last.speaker === cand.speaker || cand.speaker === null) {
            last.text = `${last.text} ${rest}`;
            continue;
          }
          cand.text = rest;
          cand.startSec = Math.max(cut, cand.startSec);
        } else if (start < cut) {
          if (endEst[i] <= cut + WHOLLY_INSIDE_SLACK_SEC) continue; // wholly inside the repeated part
          if (textCoverage(cand.text, tail) >= 0.6) continue; // same speech, different wording
          const ov = prefixOverlap(cand.text, tail);
          const rest = ov > 0 ? textAfterNormalized(cand.text, ov) : cand.text;
          if (normalizeText(rest).length < 4) continue;
          cand.text = rest;
          cand.startSec = cut;
        } else {
          const ov = prefixOverlap(cand.text, tail);
          if (ov >= 8 && ov >= normalizeText(cand.text).length * 0.85) continue; // drifted timestamp, same speech
        }
      }
      const prevStart = out.length ? out[out.length - 1].startSec : 0;
      out.push({ ...cand, startSec: Math.max(cand.startSec, prevStart) });
    }
    prevHadPart = true;
  }

  const model = parts.find((p) => p.model)?.model ?? '';
  return { utterances: out, durationSec, model, source: 'gateway', gaps };
}
