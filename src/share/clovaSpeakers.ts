/**
 * Clova speaker import (pure): reads a Clova Note export and decides, for every stored transcript block, which Clova
 * speaker overlaps it most in time. Only the speaker assignment is taken; the plugin's transcript text is kept.
 * Never throws for any string input.
 */
import { SPEAKER_LABEL_RE, formatHms, normalizeSpeakerName } from '../vault';
import { parseClovaTranscriptDetailed } from './clova';

export const OFFSET_RANGE_SEC = 30; // constant offset search: -30..+30 s, step 1 s
export const OFFSET_MIN_GAIN = 0.02; // a non-zero offset must raise purity by >= this over offset 0
export const DURATION_TOL_SEC = 20; // recording length check: tol = max(20 s, 3 %)
export const DURATION_TOL_RATIO = 0.03;
export const LAST_START_TOL_SEC = 90; // last utterance start check: tol = max(90 s, 10 % of length)
export const LAST_START_TOL_RATIO = 0.1;
export const MIN_COVERAGE = 0.3; // block covered < 30 % by any Clova span -> 'none' (kept)
export const MIXED_SHARE = 0.8; // winner holds < 80 % of the covered time -> 'mixed'
export const AMBIGUOUS_MARGIN_SEC = 1; // best - second < max(1 s, 15 % of block) -> 'ambiguous'
export const AMBIGUOUS_MARGIN_RATIO = 0.15;
export const RENAME_WINNER_SHARE = 0.9; // whole-label rename: >= 90 % of the label's matched seconds won by N
export const RENAME_OVERLAP_SHARE = 0.75; // ...and N really spoke >= 75 % of the covered time of those blocks
export const MAX_CLOVA_CHARS = 5_000_000; // UI refuses bigger files

// ---------------------------------------------------------------- parsing

export interface ClovaTurn {
  startSec: number;
  /** Normalised name; null = Clova did not name this speaker (matches SPEAKER_LABEL_RE, e.g. '참석자 1') or empty. */
  speaker: string | null;
  /** Key for overlap/purity: the name, or the raw Clova label for unnamed speakers. */
  key: string;
  chars: number;
}

export interface ClovaExport {
  title: string | null;
  /** 'YYYY-MM-DD' from line 2; null when the meta line is absent. */
  date: string | null;
  /** Recording length from line 2 (`N분 M초`); null when absent. */
  durationSec: number | null;
  /** Sorted by startSec (stable: file order kept for equal starts). */
  turns: ClovaTurn[];
  /** Distinct named speakers, first appearance in file order. */
  names: string[];
  /** Distinct raw labels of unnamed speakers. */
  unnamed: string[];
  /** Parser warnings worth showing (time going backwards, skipped empty turns). */
  warnings: string[];
  /** False when no timed `name mm:ss` headers were found (colon / whole-text fallback has no usable times). */
  timed: boolean;
}

const META_RE = /^(\d{4})\.(\d{1,2})\.(\d{1,2})\s+\S+\s+(?:오전|오후)\s+\d{1,2}:\d{2}\s*[・·•]\s*(.+)$/u;
const DUR_RE = /^(?:(\d+)\s*시간\s*)?(?:(\d+)\s*분\s*)?(?:(\d+)\s*초)?$/;
const FOOTER_RE = /^clovanote\.naver\.com\/?$/i;

function parseDuration(s: string): number | null {
  const m = DUR_RE.exec(s.trim());
  if (!m || (m[1] === undefined && m[2] === undefined && m[3] === undefined)) return null;
  return Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0);
}

const pad2 = (n: string): string => n.padStart(2, '0');

export function parseClovaExport(text: string): ClovaExport {
  const norm = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const lines = norm.split('\n');
  const blank = (i: number): boolean => i >= lines.length || lines[i].trim() === '';

  let i0 = 0;
  while (i0 < lines.length && blank(i0)) i0++;

  let title: string | null = null;
  let date: string | null = null;
  let durationSec: number | null = null;
  let headerEnd = 0; // body starts here
  let headerStripped = false;
  const readMeta = (m: RegExpExecArray): void => {
    date = `${m[1]}-${pad2(m[2])}-${pad2(m[3])}`;
    durationSec = parseDuration(m[4]);
  };
  if (i0 < lines.length) {
    const second = i0 + 1 < lines.length ? META_RE.exec(lines[i0 + 1].trim()) : null;
    const first = META_RE.exec(lines[i0].trim());
    if (second) {
      title = lines[i0].trim();
      readMeta(second);
      headerEnd = i0 + 2 + (blank(i0 + 2) ? 0 : 1);
      headerStripped = true;
    } else if (first) {
      readMeta(first);
      headerEnd = i0 + 1 + (blank(i0 + 1) ? 0 : 1);
      headerStripped = true;
    }
  }

  const body = lines.slice(headerEnd);
  while (body.length > 0 && body[body.length - 1].trim() === '') body.pop();
  if (body.length > 0 && FOOTER_RE.test(body[body.length - 1].trim())) body.pop();

  const r = parseClovaTranscriptDetailed(body.join('\n'));
  const us = r.transcript.utterances;
  const timed = us.some((u) => u.speaker !== null) && !(us.length > 1 && us.every((u) => u.startSec === 0));

  const turns: ClovaTurn[] = [];
  const names: string[] = [];
  const unnamed: string[] = [];
  if (timed) {
    for (const u of us) {
      const name = normalizeSpeakerName(u.speaker ?? '');
      const speaker = name === '' || SPEAKER_LABEL_RE.test(name) ? null : name;
      const key = speaker ?? (name || '(미상)');
      if (speaker !== null) {
        if (!names.includes(speaker)) names.push(speaker);
      } else if (!unnamed.includes(key)) {
        unnamed.push(key);
      }
      turns.push({ startSec: u.startSec, speaker, key, chars: Array.from(u.text).length });
    }
    turns.sort((a, b) => a.startSec - b.startSec); // Array.prototype.sort is stable
  }

  const warnings = r.warnings.filter((w) => !(headerStripped && w.includes('머리말로 분리')));
  return { title, date, durationSec, turns, names, unnamed, warnings, timed };
}

// ---------------------------------------------------------------- spans

export interface PluginBlockInput {
  startSec: number;
  speaker: string | null;
  text: string;
}

export interface PluginTimeline {
  utterances: PluginBlockInput[]; // transcript order (index = utterance index)
  gaps: { startSec: number; endSec: number }[];
  durationSec: number; // frontmatter duration_sec (0 = unknown)
  /** True when durationSec is not the audio length (source 'import' or 0): skips the length check. */
  durationEstimated: boolean;
}

/** How long an utterance of `chars` characters takes to say (same rule as the Clova paste importer). */
function allowance(chars: number): number {
  return Math.min(300, Math.max(5, Math.ceil(chars / 4)));
}

interface Span {
  start: number;
  end: number;
}

interface KeySpan extends Span {
  key: string;
}

/** Index of the first element of the sorted `arr` that is strictly greater than `x`. */
function upperBound(arr: number[], x: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] <= x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function pluginSpans(t: PluginTimeline): Span[] {
  const starts = [...new Set(t.utterances.map((u) => u.startSec))].sort((a, b) => a - b);
  const gapStarts = t.gaps.map((g) => g.startSec).sort((a, b) => a - b);
  return t.utterances.map((u) => {
    const s = u.startSec;
    const ni = upperBound(starts, s);
    const own = allowance(Array.from(u.text).length);
    let end: number;
    if (ni < starts.length) end = starts[ni];
    else end = t.durationSec > s ? Math.min(t.durationSec, s + own) : s + own;
    // smallest gap start >= s: a failed-transcription gap is not speech of this block
    const gi = upperBound(gapStarts, s - 1e-9);
    const gapCut = gi < gapStarts.length ? gapStarts[gi] : Infinity;
    end = Math.min(end, gapCut);
    if (end - s < 1) end = s + 1;
    return { start: s, end };
  });
}

function clovaSpans(c: ClovaExport): KeySpan[] {
  const starts = [...new Set(c.turns.map((x) => x.startSec))];
  return c.turns.map((turn) => {
    const ni = upperBound(starts, turn.startSec);
    let end: number;
    if (ni < starts.length) end = starts[ni];
    else if (c.durationSec !== null && c.durationSec > turn.startSec) end = c.durationSec;
    else end = turn.startSec + allowance(turn.chars);
    if (end - turn.startSec < 1) end = turn.startSec + 1;
    return { start: turn.startSec, end, key: turn.key };
  });
}

/** Per block: overlap seconds per Clova key (insertion order = Clova order). Clova spans are shifted by `o`. */
function overlaps(blocks: Span[], order: number[], clova: KeySpan[], o: number): Map<string, number>[] {
  const out: Map<string, number>[] = blocks.map(() => new Map<string, number>());
  let ptr = 0;
  for (const bi of order) {
    const b = blocks[bi];
    while (ptr < clova.length && clova[ptr].end + o <= b.start) ptr++;
    const m = out[bi];
    for (let k = ptr; k < clova.length && clova[k].start + o < b.end; k++) {
      const ov = Math.min(b.end, clova[k].end + o) - Math.max(b.start, clova[k].start + o);
      if (ov > 0) m.set(clova[k].key, (m.get(clova[k].key) ?? 0) + ov);
    }
  }
  return out;
}

// ---------------------------------------------------------------- offset

function purityOf(ovs: Map<string, number>[]): number {
  let top = 0;
  let all = 0;
  for (const m of ovs) {
    let max = 0;
    for (const v of m.values()) {
      all += v;
      if (v > max) max = v;
    }
    top += max;
  }
  return all > 0 ? top / all : 0;
}

function estimateOffset(blocks: Span[], order: number[], clova: KeySpan[]): number {
  const p0 = purityOf(overlaps(blocks, order, clova, 0));
  let bestO = 0;
  let bestP = p0;
  for (let o = -OFFSET_RANGE_SEC; o <= OFFSET_RANGE_SEC; o++) {
    if (o === 0) continue;
    const p = purityOf(overlaps(blocks, order, clova, o));
    const better =
      p > bestP + 1e-9 ||
      (Math.abs(p - bestP) <= 1e-9 && (Math.abs(o) < Math.abs(bestO) || (Math.abs(o) === Math.abs(bestO) && o < bestO)));
    if (better) {
      bestO = o;
      bestP = p;
    }
  }
  return bestO !== 0 && bestP - p0 >= OFFSET_MIN_GAIN ? bestO : 0;
}

// ---------------------------------------------------------------- timeline check

function lastPluginEnd(t: PluginTimeline): { lastStart: number; length: number } {
  let lastStart = 0;
  let lastText = '';
  for (const u of t.utterances) {
    if (u.startSec >= lastStart) {
      lastStart = u.startSec;
      lastText = u.text;
    }
  }
  const length = t.durationSec > 0 ? t.durationSec : lastStart + allowance(Array.from(lastText).length);
  return { lastStart, length };
}

/** Refusal text when the Clova export obviously belongs to another recording; null = plausible. */
export function checkClovaTimeline(
  t: PluginTimeline,
  c: ClovaExport,
  offsetSec: number,
  which: 'length' | 'lastStart',
): string | null {
  if (t.utterances.length === 0) return null;
  const { lastStart, length: P } = lastPluginEnd(t);
  if (which === 'length') {
    if (t.durationEstimated || c.durationSec === null) return null;
    const C = c.durationSec;
    if (Math.abs(P - C) > Math.max(DURATION_TOL_SEC, DURATION_TOL_RATIO * Math.max(P, C))) {
      return `녹음 길이가 다릅니다 (이 회의 ${formatHms(P)}, 클로바 노트 ${formatHms(C)}). 같은 녹음으로 만든 클로바 노트인지 확인해 주세요.`;
    }
    return null;
  }
  if (c.turns.length === 0) return null;
  const LP = lastStart;
  const LC = Math.max(...c.turns.map((x) => x.startSec)) + offsetSec;
  if (Math.abs(LP - LC) > Math.max(LAST_START_TOL_SEC, LAST_START_TOL_RATIO * P)) {
    return `발언 시간대가 맞지 않습니다 (마지막 발언: 이 회의 ${formatHms(LP)}, 클로바 노트 ${formatHms(LC)}). 같은 녹음으로 만든 클로바 노트인지 확인해 주세요.`;
  }
  return null;
}

// ---------------------------------------------------------------- matching

export type BlockKind = 'clear' | 'mixed' | 'ambiguous' | 'none' | 'unnamed';

export interface BlockMatch {
  index: number;
  startSec: number;
  from: string | null; // stored speaker
  to: string | null; // Clova name chosen; null = keep (kind 'none' | 'unnamed')
  kind: BlockKind;
  share: number; // winnerSec / coveredSec (0 if uncovered)
  seconds: number; // span length
  winnerSec: number;
  coveredSec: number;
  byName: Record<string, number>; // overlap seconds per named Clova speaker
  final: string | null; // speaker after import
}

export interface LabelMapping {
  label: string | null; // null = blocks without speaker, shown '(화자 미상)'
  blocks: number;
  rename: string | null; // whole-meeting rename target
  /** Final names of this label's blocks with counts, first appearance (includes the label itself when kept). */
  split: { name: string | null; blocks: number }[];
  /** Label disappears from the transcript without a whole rename (the summary keeps it). */
  dissolved: boolean;
}

export interface ClovaSpeakerPlan {
  offsetSec: number;
  blocks: BlockMatch[]; // transcript order
  finalSpeakers: (string | null)[]; // per utterance
  changed: number[]; // indices where final !== from
  rename: Record<string, string>; // whole-meeting renames only
  labels: LabelMapping[]; // first appearance in the transcript
  counts: Record<BlockKind, number>;
  speakers: string[]; // real names of finalSpeakers, first appearance = attendees after import
  mixedRatio: number; // seconds of 'mixed' + 'ambiguous' blocks / total block seconds
  warnings: string[]; // ClovaExport.warnings
}

export type ClovaPlanResult = { ok: true; plan: ClovaSpeakerPlan } | { ok: false; reason: string };

function matchBlock(
  index: number,
  u: PluginBlockInput,
  span: Span,
  ov: Map<string, number>,
  named: Set<string>,
  keyRank: Map<string, number>,
  clova: KeySpan[],
  offset: number,
): BlockMatch {
  const len = span.end - span.start;
  let covered = 0;
  for (const v of ov.values()) covered += v;
  const byName: Record<string, number> = {};
  for (const [k, v] of ov) if (named.has(k)) byName[k] = v;
  const base = {
    index,
    startSec: u.startSec,
    from: u.speaker,
    seconds: len,
    coveredSec: covered,
    byName,
    final: u.speaker,
  };
  if (covered < MIN_COVERAGE * len || ov.size === 0) {
    return { ...base, to: null, kind: 'none', share: 0, winnerSec: 0 };
  }
  let best = 0;
  for (const v of ov.values()) if (v > best) best = v;
  let tied = [...ov.entries()].filter(([, v]) => v >= best - 1e-6).map(([k]) => k);
  if (tied.length > 1) {
    const holding = tied.filter((k) =>
      clova.some((s) => s.key === k && s.start + offset <= span.start && span.start < s.end + offset),
    );
    if (holding.length === 1) tied = holding;
  }
  tied.sort((a, b) => (keyRank.get(a) ?? 0) - (keyRank.get(b) ?? 0));
  const winner = tied[0];
  let second = 0;
  for (const [k, v] of ov) if (k !== winner && v > second) second = v;
  const share = best / covered;
  const common = { ...base, share, winnerSec: best };
  if (!named.has(winner)) return { ...common, to: null, kind: 'unnamed' };
  if (second > 0 && best - second < Math.max(AMBIGUOUS_MARGIN_SEC, AMBIGUOUS_MARGIN_RATIO * len)) {
    return { ...common, to: winner, kind: 'ambiguous' };
  }
  if (share < MIXED_SHARE) return { ...common, to: winner, kind: 'mixed' };
  return { ...common, to: winner, kind: 'clear' };
}

export function planClovaSpeakers(t: PluginTimeline, c: ClovaExport): ClovaPlanResult {
  const fail = (reason: string): ClovaPlanResult => ({ ok: false, reason });
  if (t.utterances.length === 0) return fail('전사 내용이 없습니다.');
  if (!c.timed || c.turns.length === 0) {
    return fail('클로바 노트 형식(‘이름 00:00’ 줄 다음에 내용)을 찾지 못했습니다. 클로바노트에서 내보낸 텍스트를 그대로 붙여넣어 주세요.');
  }
  if (c.names.length === 0) {
    return fail('클로바 노트에 이름이 지정된 화자가 없습니다. 클로바노트에서 화자 이름을 지정한 뒤 다시 내보내 주세요.');
  }
  const lengthProblem = checkClovaTimeline(t, c, 0, 'length');
  if (lengthProblem) return fail(lengthProblem);

  const spans = pluginSpans(t);
  const order = spans.map((_, i) => i).sort((a, b) => spans[a].start - spans[b].start || a - b);
  const clova = clovaSpans(c);
  const offsetSec = estimateOffset(spans, order, clova);
  const startProblem = checkClovaTimeline(t, c, offsetSec, 'lastStart');
  if (startProblem) return fail(startProblem);

  const named = new Set(c.names);
  const keyRank = new Map<string, number>();
  for (const turn of c.turns) if (!keyRank.has(turn.key)) keyRank.set(turn.key, keyRank.size);
  const ovs = overlaps(spans, order, clova, offsetSec);
  const blocks = t.utterances.map((u, i) => matchBlock(i, u, spans[i], ovs[i], named, keyRank, clova, offsetSec));
  if (!blocks.some((b) => b.to !== null)) return fail('클로바 노트와 시간이 겹치는 발언이 없습니다.');

  // whole-label renames
  const rename: Record<string, string> = {};
  const storedLabels: string[] = [];
  for (const u of t.utterances) if (u.speaker !== null && !storedLabels.includes(u.speaker)) storedLabels.push(u.speaker);
  for (const label of storedLabels) {
    const a = blocks.filter((b) => b.from === label && b.kind !== 'none');
    const matched = a.reduce((s, b) => s + b.seconds, 0);
    if (matched <= 0) continue;
    const win = new Map<string, number>();
    for (const b of a) if (b.to !== null) win.set(b.to, (win.get(b.to) ?? 0) + b.seconds);
    if (win.size === 0) continue;
    let dominant: string | null = null;
    let top = -1;
    for (const n of c.names) {
      const v = win.get(n);
      if (v !== undefined && v > top + 1e-9) {
        top = v;
        dominant = n;
      }
    }
    if (dominant === null) continue;
    let spoke = 0;
    let coveredAll = 0;
    for (const b of a) {
      spoke += b.byName[dominant] ?? 0;
      coveredAll += b.coveredSec;
    }
    const overlapShare = coveredAll > 0 ? spoke / coveredAll : 0;
    if (dominant !== label && top / matched >= RENAME_WINNER_SHARE && overlapShare >= RENAME_OVERLAP_SHARE) {
      rename[label] = dominant;
    }
  }

  const finalSpeakers = blocks.map((b) => {
    b.final = b.to !== null ? b.to : b.from !== null && rename[b.from] !== undefined ? rename[b.from] : b.from;
    return b.final;
  });
  const changed: number[] = [];
  finalSpeakers.forEach((f, i) => {
    if (f !== blocks[i].from) changed.push(i);
  });

  const labelOrder: (string | null)[] = [];
  for (const u of t.utterances) if (!labelOrder.includes(u.speaker)) labelOrder.push(u.speaker);
  const labels: LabelMapping[] = labelOrder.map((label) => {
    const mine = blocks.filter((b) => b.from === label);
    const split: { name: string | null; blocks: number }[] = [];
    for (const b of mine) {
      const s = split.find((x) => x.name === b.final);
      if (s) s.blocks++;
      else split.push({ name: b.final, blocks: 1 });
    }
    const renameTo = label !== null && rename[label] !== undefined ? rename[label] : null;
    const dissolved = label !== null && renameTo === null && mine.length > 0 && !mine.some((b) => b.final === label);
    return { label, blocks: mine.length, rename: renameTo, split, dissolved };
  });

  const counts: Record<BlockKind, number> = { clear: 0, mixed: 0, ambiguous: 0, none: 0, unnamed: 0 };
  for (const b of blocks) counts[b.kind]++;
  const speakers: string[] = [];
  for (const f of finalSpeakers) {
    if (f !== null && !SPEAKER_LABEL_RE.test(f) && !speakers.includes(f)) speakers.push(f);
  }
  const total = blocks.reduce((s, b) => s + b.seconds, 0);
  const weak = blocks.filter((b) => b.kind === 'mixed' || b.kind === 'ambiguous').reduce((s, b) => s + b.seconds, 0);
  return {
    ok: true,
    plan: {
      offsetSec,
      blocks,
      finalSpeakers,
      changed,
      rename,
      labels,
      counts,
      speakers,
      mixedRatio: total > 0 ? weak / total : 0,
      warnings: c.warnings,
    },
  };
}
