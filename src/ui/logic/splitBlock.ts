import { SPLIT_BLOCK, groupParts, interpolateStarts, partChars, partLines, splitPieces, type Piece } from '../../transcript/splitBlock';
import { formatClock } from './transcriptRows';

export interface SplitDraft {
  pieces: Piece[];
  /** Piece indices where a new part starts (sorted). */
  cuts: number[];
  /** Speaker of every part (index 0 = the original). */
  speakers: string[];
  starts: (number | null)[];
  parts: { speaker: string; lines: string[]; startLabel: string }[];
}

/** Toggles a cut before piece `i` (piece 0 cannot start a part). */
export function toggleCut(cuts: readonly number[], i: number, pieceCount: number): number[] {
  if (i < 1 || i >= pieceCount) return [...cuts];
  return cuts.includes(i) ? cuts.filter((c) => c !== i) : [...cuts, i].sort((a, b) => a - b);
}

/**
 * Default speakers for the parts: part 0 the original; later parts alternate between `other` (the neighbouring
 * speaker, or a new label) and the original, so "A | B | A" needs no taps.
 */
export function defaultPartSpeakers(label: string, other: string, count: number): string[] {
  return Array.from({ length: count }, (_, j) => (j === 0 ? label : j % 2 === 1 ? other : label));
}

/** The draft shown in the modal and handed to `splitBlock`. `chosen` = speakers the user picked, by cut piece index. */
export function buildDraft(o: {
  text: string;
  startSec: number;
  endSec: number | null;
  label: string;
  other: string;
  cuts: readonly number[];
  chosen: ReadonlyMap<number, string>;
}): SplitDraft {
  const pieces = splitPieces(o.text);
  const cuts = [...new Set(o.cuts)].filter((c) => c >= 1 && c < pieces.length).sort((a, b) => a - b);
  const groups = groupParts(pieces, cuts);
  const defaults = defaultPartSpeakers(o.label, o.other, groups.length);
  const speakers = groups.map((_, j) => (j === 0 ? o.label : (o.chosen.get(cuts[j - 1]) ?? defaults[j])));
  const starts = interpolateStarts(o.startSec, o.endSec, groups.map(partChars));
  return {
    pieces,
    cuts,
    speakers,
    starts: starts ?? groups.map(() => null),
    parts: groups.map((g, j) => ({ speaker: speakers[j], lines: partLines(g), startLabel: starts ? formatClock(starts[j]) : '' })),
  };
}

export { SPLIT_BLOCK };

export function splitNoticeText(label: string, r: { starts: number[]; speakersChanged: boolean; peopleCreated: string[]; warnings: string[] }, speakers: string[]): string {
  const names = [...new Set(speakers.slice(1))].map((s) => `‘${s}’`).join(', ');
  let base = `‘${label}’의 발언을 ${speakers.length}개로 나눴습니다.`;
  if (r.speakersChanged) base += ` 새 부분의 화자: ${names}. 요약·할 일·결정의 화자 표기는 그대로입니다.`;
  return r.warnings.length > 0 ? `${base} ${r.warnings.join(' ')}` : base;
}
