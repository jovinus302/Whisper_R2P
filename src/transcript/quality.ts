import type { QualityFlag, SegmentPlanItem, SegmentQuality, Utterance } from '../types';

export type { QualityFlag, SegmentQuality } from '../types';

/** What `assessSegment` reads from a transcribed segment. */
export interface AssessableResult {
  utterances: Utterance[];
  finishReason?: string;
}

export interface AssessOptions {
  /** The end of the clip (after the last utterance's start) is mostly quiet, so a missing tail is plausible. */
  tailQuiet: boolean;
  /** The whole clip is mostly quiet: a sparse transcript is expected, never flagged as collapsed. Default false. */
  clipQuiet?: boolean;
  /** The recording has no loud/quiet contrast, so `tailQuiet` is unknown: only a gap of 20 % of the clip counts. Default false. */
  flat?: boolean;
}

/** A tail gap must exceed this many seconds ... */
const TAIL_GAP_MIN_SEC = 60;
/** ... and this share of the clip before the transcript counts as cut off (0.2 for flat recordings). */
const TAIL_GAP_SHARE = 0.1;
const TAIL_GAP_SHARE_FLAT = 0.2;
/** Collapse rules apply to clips at least this long. */
const COLLAPSE_MIN_SEC = 120;
const COLLAPSE_SHARE_MIN_SEC = 180;
const MIN_UTTERANCES_PER_MIN = 0.5;
const MAX_UTTERANCE_SHARE = 0.6;
const MIN_CHARS_PER_MIN = 60;
/** `repeated`: a looping reply (the same words again and again). Rules apply to clips at least this long. */
const REPEAT_MIN_SEC = 60;
const REPEAT_SHINGLE = 20;
const REPEAT_SHINGLE_STEP = 5;
/** Share of 20-character shingles that already occurred earlier in the reply. */
const REPEAT_DUP_SHARE_MAX = 0.08;
/** Share of utterances (>= 8 normalised characters) that repeat an earlier utterance exactly. */
const REPEAT_UTTERANCE_SHARE_MAX = 0.15;
const REPEAT_MIN_UTTERANCE_CHARS = 8;
const REPEAT_MIN_UTTERANCES = 8;
/** Normal speech is about 340 characters per minute; a loop reaches 800 and more. */
const REPEAT_CHARS_PER_MIN_MAX = 800;

const squash = (s: string): string => s.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/** Share of 20-character shingles (every 5th position of the normalised reply text) that repeat an earlier shingle. */
export function duplicateShingleShare(texts: string[]): number {
  const all = squash(texts.join(' '));
  const seen = new Set<string>();
  let total = 0;
  let dup = 0;
  for (let i = 0; i + REPEAT_SHINGLE <= all.length; i += REPEAT_SHINGLE_STEP) {
    const sh = all.slice(i, i + REPEAT_SHINGLE);
    total++;
    if (seen.has(sh)) dup++;
    else seen.add(sh);
  }
  return total > 0 ? dup / total : 0;
}

/** Share of utterances (at least 8 normalised characters) that exactly repeat an earlier one. */
export function repeatedUtteranceShare(texts: string[]): number {
  const seen = new Set<string>();
  let dup = 0;
  for (const t of texts) {
    const n = squash(t);
    if (n.length < REPEAT_MIN_UTTERANCE_CHARS) continue;
    if (seen.has(n)) dup++;
    else seen.add(n);
  }
  return texts.length > 0 ? dup / texts.length : 0;
}

/** Length of the clip that was sent: the segment plus its repeated lead. */
export function clipSeconds(item: SegmentPlanItem): number {
  return item.endSec - item.startSec + item.leadOverlapSec;
}

/**
 * Detects a reply that parsed but is not a complete transcript of its clip.
 *  - `truncated`: the model stopped at its token limit, or the last utterance starts long before the clip ends while the
 *    end of the clip is not quiet (normal gaps are 6-12 s).
 *  - `collapsed`: far too few utterances for the clip length, or one utterance holds most of the text (one block without
 *    timestamps/labels, or "stopped after one sentence").
 *  - `repeated`: the reply loops (many duplicate 20-character shingles or exactly repeated utterances, or far more text per
 *    minute than speech allows).
 * Pure: it never looks at the audio; the caller supplies the quietness facts.
 */
export function assessSegment(result: AssessableResult, item: SegmentPlanItem, o: AssessOptions): SegmentQuality {
  const D = Math.max(0, clipSeconds(item));
  const us = result.utterances;
  const lastStart = us.length > 0 ? Math.max(...us.map((u) => u.startSec)) : 0;
  const tailGapSec = us.length > 0 ? Math.max(0, D - lastStart) : D;
  const minutes = D / 60;
  const chars = us.reduce((n, u) => n + u.text.length, 0);
  const longest = us.reduce((m, u) => Math.max(m, u.text.length), 0);
  const utterancesPerMin = minutes > 0 ? us.length / minutes : 0;
  const charsPerMin = minutes > 0 ? chars / minutes : 0;
  const maxUtteranceShare = chars > 0 ? longest / chars : 0;

  const flags: QualityFlag[] = [];
  const gapShare = o.flat ? TAIL_GAP_SHARE_FLAT : TAIL_GAP_SHARE;
  const tailQuiet = o.flat ? false : o.tailQuiet;
  if (result.finishReason === 'length' || (tailGapSec > Math.max(TAIL_GAP_MIN_SEC, gapShare * D) && !tailQuiet)) {
    flags.push('truncated');
  }
  if (
    D >= COLLAPSE_MIN_SEC &&
    !o.clipQuiet &&
    (utterancesPerMin < MIN_UTTERANCES_PER_MIN ||
      (D >= COLLAPSE_SHARE_MIN_SEC && maxUtteranceShare > MAX_UTTERANCE_SHARE) ||
      charsPerMin < MIN_CHARS_PER_MIN)
  ) {
    flags.push('collapsed');
  }
  if (D >= REPEAT_MIN_SEC && us.length > 0) {
    const texts = us.map((u) => u.text);
    if (
      duplicateShingleShare(texts) > REPEAT_DUP_SHARE_MAX ||
      (us.length >= REPEAT_MIN_UTTERANCES && repeatedUtteranceShare(texts) > REPEAT_UTTERANCE_SHARE_MAX) ||
      charsPerMin > REPEAT_CHARS_PER_MIN_MAX
    ) {
      flags.push('repeated');
    }
  }
  const q: SegmentQuality = { flags, tailGapSec, utterancesPerMin, charsPerMin, maxUtteranceShare };
  if (result.finishReason !== undefined) q.finishReason = result.finishReason;
  return q;
}
