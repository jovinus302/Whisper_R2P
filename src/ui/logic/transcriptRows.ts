import { buildClipboardText } from '../../share';
import type { Transcript, TranscriptGap } from '../../types';
import { SPEAKER_LABEL_RE, renderTranscriptLines, type MeetingDoc } from '../../vault';

export const UNKNOWN_SPEAKER = '(화자 미상)';
export const SPEAKER_COLORS = 8;

export interface UtteranceRow {
  /** Index in transcript.utterances. */
  index: number;
  startSec: number;
  /** Next row start; transcript.durationSec for the last when larger; else null. */
  endSec: number | null;
  speaker: string | null;
  /** speaker ?? UNKNOWN_SPEAKER */
  speakerKey: string;
  /** 0..7 by first appearance. */
  colorIndex: number;
  initial: string;
  text: string;
  timeLabel: string;
}

export type TranscriptItem =
  | { kind: 'utt'; row: UtteranceRow }
  | { kind: 'gap'; startSec: number; endSec: number; label: string };

/** '0:42', '12:05', '1:02:09' */
export function formatClock(sec: number): string {
  const s = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const rr = String(r).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${rr}` : `${m}:${rr}`;
}

/** A stretch of the recording whose transcript may be incomplete, in words the user can read. */
export interface GapNote {
  startSec: number;
  endSec: number;
  kind: 'truncated' | 'collapsed' | 'repeated' | 'failed';
  text: string;
}

const TRUNCATED_RE = /끊겼/;
const COLLAPSED_RE = /깨져/;
const REPEATED_RE = /반복/;

/** Transcript gaps -> notes for the user. Quality warnings and failed ranges; everything is sorted by start. */
export function gapNote(g: Pick<TranscriptGap, 'startSec' | 'endSec' | 'reason'>): GapNote {
  const range = `${formatClock(g.startSec)}–${formatClock(g.endSec)}`;
  if (TRUNCATED_RE.test(g.reason)) return { startSec: g.startSec, endSec: g.endSec, kind: 'truncated', text: `${range} 구간이 잘렸을 수 있습니다` };
  if (COLLAPSED_RE.test(g.reason)) {
    return { startSec: g.startSec, endSec: g.endSec, kind: 'collapsed', text: `${range} 구간의 일부가 빠졌을 수 있습니다` };
  }
  if (REPEATED_RE.test(g.reason)) return { startSec: g.startSec, endSec: g.endSec, kind: 'repeated', text: `${range} 구간에 같은 말이 반복됐을 수 있습니다` };
  return { startSec: g.startSec, endSec: g.endSec, kind: 'failed', text: `${range} 구간은 전사하지 못했습니다` };
}

export function gapNotes(gaps: readonly TranscriptGap[]): GapNote[] {
  return [...gaps].sort((a, b) => a.startSec - b.startSec).map(gapNote);
}

/** '화자 2' -> '2', 'Speaker3' -> '3', '김하늘' -> '김', null -> '?' */
export function initialOf(speaker: string | null): string {
  const s = speaker?.trim() ?? '';
  if (s === '') return '?';
  if (SPEAKER_LABEL_RE.test(s)) return /(\d+)$/.exec(s)?.[1] ?? '?';
  return Array.from(s)[0] ?? '?';
}

export function speakerColorMap(t: Transcript): Map<string, number> {
  const map = new Map<string, number>();
  for (const u of t.utterances) {
    const key = u.speaker && u.speaker.trim() !== '' ? u.speaker : UNKNOWN_SPEAKER;
    if (!map.has(key)) map.set(key, map.size % SPEAKER_COLORS);
  }
  return map;
}

/** One item per utterance, with failed ranges merged in by time. */
export function buildTranscriptItems(t: Transcript): TranscriptItem[] {
  const colors = speakerColorMap(t);
  const gaps = [...t.gaps].sort((a, b) => a.startSec - b.startSec);
  const items: TranscriptItem[] = [];
  let gi = 0;
  const pushGaps = (before: number): void => {
    while (gi < gaps.length && gaps[gi].startSec <= before) {
      const g = gaps[gi++];
      items.push({ kind: 'gap', startSec: g.startSec, endSec: g.endSec, label: gapLabel(g) });
    }
  };
  const n = t.utterances.length;
  for (let i = 0; i < n; i++) {
    const u = t.utterances[i];
    pushGaps(u.startSec);
    const speaker = u.speaker && u.speaker.trim() !== '' ? u.speaker : null;
    const key = speaker ?? UNKNOWN_SPEAKER;
    const next = i + 1 < n ? t.utterances[i + 1].startSec : t.durationSec > u.startSec ? t.durationSec : null;
    items.push({
      kind: 'utt',
      row: {
        index: i,
        startSec: u.startSec,
        endSec: next,
        speaker,
        speakerKey: key,
        colorIndex: colors.get(key) ?? 0,
        initial: initialOf(speaker),
        text: u.text,
        timeLabel: formatClock(u.startSec),
      },
    });
  }
  pushGaps(Infinity);
  return items;
}

export function queryTokens(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter((t) => t !== '');
}

/** Lower-cased search text per item; build once per load. */
export function searchIndex(items: TranscriptItem[]): string[] {
  return items.map((it) => (it.kind === 'utt' ? `${it.row.speakerKey} ${it.row.text}`.toLowerCase() : ''));
}

/** Item indices matching every token (text or speaker). Gaps never match. */
export function searchItems(items: TranscriptItem[], query: string, index?: string[]): number[] {
  const tokens = queryTokens(query);
  if (tokens.length === 0) return [];
  const hay = index ?? searchIndex(items);
  const out: number[] = [];
  for (let i = 0; i < items.length; i++) {
    if (items[i].kind !== 'utt') continue;
    const h = hay[i];
    if (tokens.every((t) => h.includes(t))) out.push(i);
  }
  return out;
}

/** Non-overlapping, sorted ranges of the tokens inside `text` (case-insensitive). */
export function highlightRanges(text: string, query: string): [number, number][] {
  const tokens = queryTokens(query);
  if (tokens.length === 0) return [];
  const lower = text.toLowerCase();
  const raw: [number, number][] = [];
  for (const t of tokens) {
    let from = 0;
    for (;;) {
      const at = lower.indexOf(t, from);
      if (at < 0) break;
      raw.push([at, at + t.length]);
      from = at + t.length;
    }
  }
  raw.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const out: [number, number][] = [];
  for (const r of raw) {
    const last = out[out.length - 1];
    if (last && r[0] < last[1]) {
      if (r[1] > last[1]) last[1] = r[1];
    } else out.push([r[0], r[1]]);
  }
  return out;
}

/** Index of the last item starting at or before `sec` (an utterance when possible); 0 when before all. */
export function nearestItemIndex(items: TranscriptItem[], sec: number): number {
  const start = (it: TranscriptItem): number => (it.kind === 'utt' ? it.row.startSec : it.startSec);
  let lo = 0;
  let hi = items.length - 1;
  let best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (start(items[mid]) <= sec) {
      best = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  while (best > 0 && items[best].kind !== 'utt') best--;
  return best;
}

function subset(t: Transcript, indices: number[]): Transcript {
  const uniq = [...new Set(indices)].filter((i) => i >= 0 && i < t.utterances.length).sort((a, b) => a - b);
  return { ...t, utterances: uniq.map((i) => t.utterances[i]), gaps: [] };
}

/** Lines like `[00:01:05] 김하늘: ...` for the selected utterances. */
export function selectionText(t: Transcript, indices: number[]): string {
  return renderTranscriptLines(subset(t, indices));
}

export const SELECTION_HEADING = '## 전사 일부 (선택한 발언)';

/** The GPT copy format (header + lines) with the heading changed to say it is a part. */
export function selectionForGpt(doc: MeetingDoc, t: Transcript, indices: number[]): string {
  const text = buildClipboardText({ kind: 'transcript' }, { meeting: doc, transcript: subset(t, indices), project: null });
  return text.replace('\n## 전사 전문\n', `\n${SELECTION_HEADING}\n`);
}

/** Label of a gap row: quality warnings read as a note, failed ranges keep the plain label. */
function gapLabel(g: TranscriptGap): string {
  const n = gapNote(g);
  return n.kind === 'failed' ? `전사 실패 구간 ${formatClock(g.startSec)}–${formatClock(g.endSec)}` : n.text;
}
