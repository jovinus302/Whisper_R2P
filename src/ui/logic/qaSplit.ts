import type { SplitBlockInput, SplitPartSpec, SplitSuggestion } from '../../app';
import { newSpeakerLabel } from './personRank';
import { buildDraft } from './splitBlock';

export interface ReviewRow {
  s: SplitSuggestion;
  /** Resolved speaker per part ([0] = the block's own speaker). */
  speakers: string[];
  /** The speakers as proposed (before the user used 직접 고치기). */
  proposed: string[];
  /** Parts as they will be written. */
  parts: SplitPartSpec[];
  checked: boolean;
  /** Ticked when the list opened. */
  preticked: boolean;
  edited: boolean;
}

/**
 * Rows of the review list: a part with no speaker ("new") gets one fresh generic label per block (distinct across
 * blocks and from the meeting's labels); only high-confidence suggestions start ticked.
 */
export function reviewRows(suggestions: readonly SplitSuggestion[], labels: readonly string[], endSec: (index: number) => number | null = () => null): ReviewRow[] {
  const taken = [...labels];
  return suggestions.map((s) => {
    let fresh: string | null = null;
    const speakers = s.speakers.map((sp, j) => {
      if (j === 0) return s.label;
      if (sp !== null) return sp;
      if (fresh === null) {
        fresh = newSpeakerLabel(taken);
        taken.push(fresh);
      }
      return fresh;
    });
    const parts = partsOf(s, speakers, endSec(s.index));
    const checked = s.confidence === 'high';
    return { s, speakers, proposed: speakers, parts, checked, preticked: checked, edited: false };
  });
}

function partsOf(s: SplitSuggestion, speakers: readonly string[], endSec: number | null): SplitPartSpec[] {
  const chosen = new Map<number, string>();
  s.cuts.forEach((c, k) => chosen.set(c, speakers[k + 1]));
  const d = buildDraft({ text: s.text, startSec: s.startSec, endSec, label: s.label, other: s.label, cuts: s.cuts, chosen });
  return d.parts.map((p) => ({ speaker: p.speaker, lines: p.lines }));
}

/** The row after the user fixed it by hand in the split dialog (ticked from then on). */
export function rowWithParts(row: ReviewRow, parts: SplitPartSpec[]): ReviewRow {
  const speakers = parts.map((p) => p.speaker);
  return { ...row, parts, speakers, checked: true, edited: true };
}

export function speakersChanged(row: ReviewRow): boolean {
  return row.speakers.length !== row.proposed.length || row.speakers.some((x, i) => x !== row.proposed[i]);
}

/** Ticked rows as `splitBlocks` input. */
export function toSplitItems(rows: readonly ReviewRow[]): SplitBlockInput[] {
  return rows.filter((r) => r.checked).map((r) => ({ index: r.s.index, label: r.s.label, startSec: r.s.startSec, parts: r.parts }));
}

export function batchNoticeText(applied: number, skipped: number): string {
  return `${applied}개 발언을 나눴습니다.${skipped > 0 ? ` ${skipped}개는 그 사이 바뀌어 건너뛰었습니다.` : ''}`;
}
