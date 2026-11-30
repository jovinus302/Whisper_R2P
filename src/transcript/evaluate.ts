import type { Utterance } from '../types';

/**
 * Deterministic transcript evaluation against a reference (speaker attribution, completeness, boundary effects, run stability).
 * Pure: no I/O. Text is normalised to letters/digits and aligned per character (banded LCS constrained by time), because Korean has
 * no reliable word boundary. Reference speakers are reported as R1..Rn (by descending character count) unless `showNames` is set.
 */

export interface EvalOptions {
  /** Planned segment length; enables boundary and label-drift analysis. */
  segmentSeconds?: number;
  /**
   * Explicit segment boundaries (global seconds, e.g. the real `plan.items[k].startSec` for k >= 1). When given they replace the
   * multiples of `segmentSeconds` for the boundary windows and the label-drift segments, and enable that analysis on their own.
   */
  boundaries?: number[];
  /** Half-width (s) of the window around each segment boundary. Default 20. */
  boundaryWindowSec?: number;
  /** Time band (s) for the alignment: only characters whose estimated times differ by at most this may match. Default 90. */
  bandSec?: number;
  /** Matched runs shorter than this are treated as chance matches, unless they are a whole short utterance on both sides. Default 3. */
  minRun?: number;
  /** Reference units with a smaller matched share count as omitted. Default 0.3. */
  omissionThreshold?: number;
  /** Units shorter than this many normalised characters count as "short" (backchannel-like). Default 10. */
  shortChars?: number;
  /** A speaker needs this many matched chars in a segment to take part in drift detection. Default 100. */
  driftMinChars?: number;
  /** Keep real reference speaker names in the output instead of R1..Rn. */
  showNames?: boolean;
}

interface Doc {
  /** Normalised characters (one code point each). */
  chars: string[];
  utt: Int32Array;
  time: Float64Array;
  spk: string[]; // per utterance
  uttStart: number[]; // first char index per utterance
  uttLen: number[];
}

export function normalizeForEval(s: string): string[] {
  return Array.from(s.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, ''));
}

function buildDoc(utts: Utterance[], unspecified: string): Doc {
  const items = utts.map((u) => ({ chars: normalizeForEval(u.text), start: u.startSec, spk: u.speaker ?? unspecified }));
  const starts: number[] = [];
  let run = 0;
  for (const it of items) {
    run = Math.max(run, it.start);
    starts.push(run);
  }
  // Seconds per character, from all but the last utterance (the last has no following start to interpolate to).
  let totC = 0;
  for (let k = 0; k + 1 < items.length; k++) totC += items[k].chars.length;
  const span = items.length > 1 ? starts[items.length - 1] - starts[0] : 0;
  const rate = totC > 0 && span > 0 ? span / totC : 0.25;

  const chars: string[] = [];
  const utt: number[] = [];
  const time: number[] = [];
  const uttStart: number[] = [];
  const uttLen: number[] = [];
  items.forEach((it, k) => {
    const n = it.chars.length;
    uttStart.push(chars.length);
    uttLen.push(n);
    const end = k + 1 < items.length ? Math.max(starts[k + 1], starts[k]) : starts[k] + n * rate;
    for (let c = 0; c < n; c++) {
      chars.push(it.chars[c]);
      utt.push(k);
      time.push(starts[k] + ((end - starts[k]) * c) / Math.max(1, n));
    }
  });
  return { chars, utt: Int32Array.from(utt), time: Float64Array.from(time), spk: items.map((i) => i.spk), uttStart, uttLen };
}

/** Banded LCS. Returns matched pairs [refIdx, hypIdx], increasing in both. */
function bandedLcs(a: Doc, b: Doc, bandSec: number): Array<[number, number]> {
  const n = a.chars.length;
  const m = b.chars.length;
  if (n === 0 || m === 0) return [];
  const lo = new Int32Array(n + 1);
  const hi = new Int32Array(n + 1);
  let p = 0;
  let q = -1;
  for (let i = 1; i <= n; i++) {
    const t = a.time[i - 1];
    while (p < m && b.time[p] < t - bandSec) p++;
    if (q < p - 1) q = p - 1;
    while (q + 1 < m && b.time[q + 1] <= t + bandSec) q++;
    lo[i] = p + 1; // 1-based columns
    hi[i] = Math.max(q + 1, p); // ensure hi >= lo - 1
  }
  const off = new Float64Array(n + 2);
  for (let i = 1; i <= n; i++) off[i + 1] = off[i] + Math.max(0, hi[i] - lo[i] + 1);
  const dir = new Uint8Array(off[n + 1]); // 0 stop, 1 diag, 2 up, 3 left
  let prev = new Int32Array(m + 2);
  let cur = new Int32Array(m + 2);
  let prevLo = 1;
  let prevHi = m; // row 0: all zeros, everything in range
  let best = 0;
  let bi = 0;
  let bj = 0;
  for (let i = 1; i <= n; i++) {
    const l = lo[i];
    const h = hi[i];
    const ch = a.chars[i - 1];
    let left = 0;
    for (let j = l; j <= h; j++) {
      const up = j >= prevLo && j <= prevHi ? prev[j] : 0;
      const dg = j - 1 >= prevLo && j - 1 <= prevHi ? prev[j - 1] : 0;
      let v: number;
      let d: number;
      const match = b.chars[j - 1] === ch;
      if (match && dg + 1 >= up && dg + 1 >= left) {
        v = dg + 1;
        d = 1;
      } else if (up >= left) {
        v = up;
        d = 2;
      } else {
        v = left;
        d = 3;
      }
      if (v === 0) d = 0;
      cur[j] = v;
      dir[off[i] + (j - l)] = d;
      left = v;
      if (v > best) {
        best = v;
        bi = i;
        bj = j;
      }
    }
    const t = prev;
    prev = cur;
    cur = t;
    prevLo = l;
    prevHi = h;
  }
  const pairs: Array<[number, number]> = [];
  let i = bi;
  let j = bj;
  while (i > 0 && j > 0) {
    if (j < lo[i] || j > hi[i]) break;
    const d = dir[off[i] + (j - lo[i])];
    if (d === 0) break;
    if (d === 1) {
      pairs.push([i - 1, j - 1]);
      i--;
      j--;
    } else if (d === 2) i--;
    else j--;
  }
  return pairs.reverse();
}

/** Drops chance matches: keeps runs of consecutive pairs of length >= minRun, or a short run that is a whole utterance on both sides. */
function filterRuns(pairs: Array<[number, number]>, a: Doc, b: Doc, minRun: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let s = 0;
  while (s < pairs.length) {
    let e = s + 1;
    while (e < pairs.length && pairs[e][0] === pairs[e - 1][0] + 1 && pairs[e][1] === pairs[e - 1][1] + 1) e++;
    const len = e - s;
    let keep = len >= minRun;
    if (!keep) {
      const [i0, j0] = pairs[s];
      const ua = a.utt[i0];
      const ub = b.utt[j0];
      keep = a.uttLen[ua] === len && b.uttLen[ub] === len && Math.abs(a.time[i0] - b.time[j0]) <= 10;
    }
    if (keep) for (let k = s; k < e; k++) out.push(pairs[k]);
    s = e;
  }
  return out;
}

/** Maximum-weight one-to-one assignment (Hungarian). weights[r][c]; returns assignment[r] = c or -1. */
export function optimalAssignment(weights: number[][]): number[] {
  const R = weights.length;
  const C = R ? weights[0].length : 0;
  const N = Math.max(R, C);
  if (N === 0) return [];
  const cost = (r: number, c: number) => (r < R && c < C ? -weights[r][c] : 0);
  const u = new Array<number>(N + 1).fill(0);
  const v = new Array<number>(N + 1).fill(0);
  const pj = new Array<number>(N + 1).fill(0);
  const way = new Array<number>(N + 1).fill(0);
  for (let i = 1; i <= N; i++) {
    pj[0] = i;
    let j0 = 0;
    const minv = new Array<number>(N + 1).fill(Infinity);
    const used = new Array<boolean>(N + 1).fill(false);
    do {
      used[j0] = true;
      const i0 = pj[j0];
      let delta = Infinity;
      let j1 = 0;
      for (let j = 1; j <= N; j++) {
        if (used[j]) continue;
        const cur = cost(i0 - 1, j - 1) - u[i0] - v[j];
        if (cur < minv[j]) {
          minv[j] = cur;
          way[j] = j0;
        }
        if (minv[j] < delta) {
          delta = minv[j];
          j1 = j;
        }
      }
      for (let j = 0; j <= N; j++) {
        if (used[j]) {
          u[pj[j]] += delta;
          v[j] -= delta;
        } else minv[j] -= delta;
      }
      j0 = j1;
    } while (pj[j0] !== 0);
    do {
      const j1 = way[j0];
      pj[j0] = pj[j1];
      j0 = j1;
    } while (j0);
  }
  const res = new Array<number>(R).fill(-1);
  for (let j = 1; j <= N; j++) {
    const r = pj[j] - 1;
    if (r >= 0 && r < R && j - 1 < C) res[r] = j - 1;
  }
  return res;
}

export interface Alignment {
  ref: Doc;
  hyp: Doc;
  /** matchedHyp[i] = hyp char index aligned to reference char i, or -1. */
  matchedHyp: Int32Array;
  matchedRef: Int32Array;
}

export function alignTranscripts(ref: Utterance[], hyp: Utterance[], opts: EvalOptions = {}): Alignment {
  const r = buildDoc(ref, '?');
  const h = buildDoc(hyp, '(none)');
  const pairs = filterRuns(bandedLcs(r, h, opts.bandSec ?? 90), r, h, opts.minRun ?? 3);
  const matchedHyp = new Int32Array(r.chars.length).fill(-1);
  const matchedRef = new Int32Array(h.chars.length).fill(-1);
  for (const [i, j] of pairs) {
    matchedHyp[i] = j;
    matchedRef[j] = i;
  }
  return { ref: r, hyp: h, matchedHyp, matchedRef };
}

// ---------------------------------------------------------------------------------------------------------------------------------

export interface SpeakerMapping {
  /** Reference speaker (display id) -> hypothesis label, or null when none was assigned. */
  map: Record<string, string | null>;
  unmappedHypLabels: string[];
}

export interface SplitInfo {
  ref: string;
  labels: Array<{ label: string; share: number }>;
}
export interface MergeInfo {
  label: string;
  refs: Array<{ ref: string; share: number }>;
}

export interface SideStat {
  refChars: number;
  coverage: number;
  speakerAccuracy: number | null;
}
export interface BoundaryStats {
  boundaries: number[];
  /** Per boundary: the window before it (end of the earlier segment) and after it (start of the next one). */
  perBoundary: Array<{ at: number; before: SideStat; after: SideStat }>;
  windowSec: number;
  boundary: { refChars: number; matched: number; coverage: number; speakerAccuracy: number | null };
  interior: { refChars: number; matched: number; coverage: number; speakerAccuracy: number | null };
}

export interface SegmentDrift {
  segment: number;
  fromSec: number;
  toSec: number;
  matchedChars: number;
  /** Reference speakers whose best label in this segment differs from the global mapping. */
  permuted: Array<{ ref: string; globalLabel: string | null; segmentLabel: string }>;
  /** Labels first seen in this segment that dominantly carry an already-seen reference speaker whose earlier label differs. */
  newLabelForExisting: Array<{ label: string; ref: string; earlierLabel: string }>;
}

export interface RunEval {
  refChars: number;
  hypChars: number;
  matchedChars: number;
  coverage: number;
  precision: number;
  speakerAccuracy: number;
  /** Mean of the per-reference-speaker accuracies (each speaker weighs the same, unlike the char-weighted figure). */
  macroSpeakerAccuracy: number;
  /** Like `macroSpeakerAccuracy`, but only over reference speakers with at least 50 reference chars (tiny speakers are noise). */
  macroSpeakerAccuracyMin50: number;
  /**
   * Speaker accuracy after merging hypothesis labels: every label is mapped to its argmax reference speaker (many-to-one),
   * accuracy = sum of the per-label maxima / matched. This is what the user gets after merging labels in the UI.
   */
  mergedSpeakerAccuracy: number;
  /** Per hypothesis label: matched chars, share of them belonging to the label's dominant reference speaker, and that speaker. */
  labelPurity: Record<string, { chars: number; purity: number; topRef: string }>;
  /** Lowest purity among labels with at least 100 matched chars (null when there is none). */
  minLabelPurity: number | null;
  mapping: SpeakerMapping;
  refSpeakerChars: Record<string, number>;
  /** confusion[ref][label] = matched ref chars of `ref` aligned to hyp text labelled `label`. */
  confusion: Record<string, Record<string, number>>;
  /** Share of each reference speaker's matched chars labelled correctly (via the mapping). */
  perSpeakerAccuracy: Record<string, number | null>;
  splits: SplitInfo[];
  merges: MergeInfo[];
  omissions: {
    unit: 'sentence';
    threshold: number;
    all: { total: number; omitted: number; share: number };
    short: { total: number; omitted: number; share: number };
    long: { total: number; omitted: number; share: number };
    utterances: { total: number; omitted: number; share: number };
  };
  boundary: BoundaryStats | null;
  drift: { segments: SegmentDrift[]; permutedSegments: number; newLabelSegments: number } | null;
}

const ratio = (a: number, b: number) => (b > 0 ? a / b : 0);

function splitSentences(text: string): string[] {
  const parts = text.split(/(?<=[.?!…。])\s+/).map((s) => s.trim()).filter(Boolean);
  return parts.length ? parts : [text];
}

/** Reference chars range per sentence unit (indices into the doc's char arrays). */
function sentenceUnits(ref: Doc, utts: Utterance[]): Array<[number, number]> {
  const units: Array<[number, number]> = [];
  utts.forEach((u, k) => {
    let at = ref.uttStart[k];
    for (const s of splitSentences(u.text)) {
      const len = normalizeForEval(s).length;
      if (len > 0) units.push([at, at + len]);
      at += len;
    }
  });
  return units;
}

function argmaxRow(row: Record<string, number>): string | null {
  let best: string | null = null;
  let bv = 0;
  for (const [k, v] of Object.entries(row)) if (v > bv || (v === bv && best !== null && k < best)) (best = k), (bv = v);
  return best;
}

/** Builds ref-id x label count table from chosen reference char indices. */
function table(al: Alignment, ids: Map<string, string>, include: (i: number) => boolean) {
  const t: Record<string, Record<string, number>> = {};
  for (let i = 0; i < al.ref.chars.length; i++) {
    const j = al.matchedHyp[i];
    if (j < 0 || !include(i)) continue;
    const rs = ids.get(al.ref.spk[al.ref.utt[i]])!;
    const hl = al.hyp.spk[al.hyp.utt[j]];
    (t[rs] ??= {})[hl] = (t[rs][hl] ?? 0) + 1;
  }
  return t;
}

function assign(tab: Record<string, Record<string, number>>, refIds: string[]): Record<string, string | null> {
  const labels = [...new Set(Object.values(tab).flatMap((r) => Object.keys(r)))].sort();
  const w = refIds.map((r) => labels.map((l) => tab[r]?.[l] ?? 0));
  const as = optimalAssignment(w);
  const map: Record<string, string | null> = {};
  refIds.forEach((r, k) => {
    const c = as[k];
    map[r] = c >= 0 && labels.length && w[k][c] > 0 ? labels[c] : null;
  });
  return map;
}

export function speakerIds(ref: Utterance[], showNames: boolean): Map<string, string> {
  const counts = new Map<string, number>();
  for (const u of ref) {
    const k = u.speaker ?? '?';
    counts.set(k, (counts.get(k) ?? 0) + normalizeForEval(u.text).length);
  }
  const order = [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map((e) => e[0]);
  return new Map(order.map((name, k) => [name, showNames ? name : `R${k + 1}`]));
}

export function evaluateRun(refUtts: Utterance[], hypUtts: Utterance[], opts: EvalOptions = {}, preAligned?: Alignment): RunEval {
  const al = preAligned ?? alignTranscripts(refUtts, hypUtts, opts);
  const ids = speakerIds(refUtts, !!opts.showNames);
  const refIds = [...new Set(ids.values())];
  const n = al.ref.chars.length;
  const m = al.hyp.chars.length;

  const tab = table(al, ids, () => true);
  const map = assign(tab, refIds);
  const mappedLabels = new Set(Object.values(map).filter((x): x is string => !!x));
  const allLabels = [...new Set(al.hyp.spk)];
  const unmapped = allLabels.filter((l) => !mappedLabels.has(l)).sort();

  let matched = 0;
  let correct = 0;
  const refSpeakerChars: Record<string, number> = {};
  for (let i = 0; i < n; i++) {
    const rs = ids.get(al.ref.spk[al.ref.utt[i]])!;
    refSpeakerChars[rs] = (refSpeakerChars[rs] ?? 0) + 1;
  }
  const perOk: Record<string, number> = {};
  const perAll: Record<string, number> = {};
  for (let i = 0; i < n; i++) {
    const j = al.matchedHyp[i];
    if (j < 0) continue;
    matched++;
    const rs = ids.get(al.ref.spk[al.ref.utt[i]])!;
    perAll[rs] = (perAll[rs] ?? 0) + 1;
    if (map[rs] === al.hyp.spk[al.hyp.utt[j]]) {
      correct++;
      perOk[rs] = (perOk[rs] ?? 0) + 1;
    }
  }
  const perSpeakerAccuracy: Record<string, number | null> = {};
  for (const r of refIds) perSpeakerAccuracy[r] = perAll[r] ? (perOk[r] ?? 0) / perAll[r] : null;

  // Splits (one reference speaker spread over several labels) and merges (one label covering several reference speakers).
  const splits: SplitInfo[] = [];
  for (const r of refIds) {
    const row = tab[r] ?? {};
    const tot = Object.values(row).reduce((x, y) => x + y, 0);
    const ls = Object.entries(row)
      .map(([label, c]) => ({ label, share: ratio(c, tot) }))
      .filter((x) => x.share >= 0.1)
      .sort((a, b) => b.share - a.share);
    if (ls.length > 1) splits.push({ ref: r, labels: ls });
  }
  const merges: MergeInfo[] = [];
  for (const l of allLabels) {
    const col = refIds.map((r) => ({ ref: r, c: tab[r]?.[l] ?? 0 }));
    const tot = col.reduce((x, y) => x + y.c, 0);
    const rs = col.map((x) => ({ ref: x.ref, share: ratio(x.c, tot) })).filter((x) => x.share >= 0.1).sort((a, b) => b.share - a.share);
    if (rs.length > 1) merges.push({ label: l, refs: rs });
  }

  // Omissions.
  const thr = opts.omissionThreshold ?? 0.3;
  const shortN = opts.shortChars ?? 10;
  const cnt = () => ({ total: 0, omitted: 0, share: 0 });
  const all = cnt();
  const sh = cnt();
  const lg = cnt();
  const ut = cnt();
  const frac = (a: number, b: number) => {
    let c = 0;
    for (let i = a; i < b; i++) if (al.matchedHyp[i] >= 0) c++;
    return c / (b - a);
  };
  for (const [a, b] of sentenceUnits(al.ref, refUtts)) {
    const om = frac(a, b) < thr;
    for (const c of [all, b - a < shortN ? sh : lg]) {
      c.total++;
      if (om) c.omitted++;
    }
  }
  al.ref.uttStart.forEach((a, k) => {
    const len = al.ref.uttLen[k];
    if (!len) return;
    ut.total++;
    if (frac(a, a + len) < thr) ut.omitted++;
  });
  for (const c of [all, sh, lg, ut]) c.share = ratio(c.omitted, c.total);

  // Label purity and merged accuracy (many-to-one label -> reference speaker).
  const byLabel: Record<string, Record<string, number>> = {};
  for (const [r, row] of Object.entries(tab)) for (const [l, c] of Object.entries(row)) (byLabel[l] ??= {})[r] = c;
  const labelPurity: RunEval['labelPurity'] = {};
  let mergedOk = 0;
  for (const [l, col] of Object.entries(byLabel)) {
    const tot = Object.values(col).reduce((x, y) => x + y, 0);
    const top = argmaxRow(col);
    const mx = top ? col[top] : 0;
    mergedOk += mx;
    labelPurity[l] = { chars: tot, purity: ratio(mx, tot), topRef: top ?? '-' };
  }
  const bigPurities = Object.values(labelPurity).filter((x) => x.chars >= 100).map((x) => x.purity);

  const segSec = opts.segmentSeconds;
  const explicit = opts.boundaries ? [...opts.boundaries].sort((a, b) => a - b) : null;
  let boundary: BoundaryStats | null = null;
  let drift: RunEval['drift'] = null;
  if (explicit || (segSec && segSec > 0)) {
    const win = opts.boundaryWindowSec ?? 20;
    const lastT = n ? al.ref.time[n - 1] : 0;
    const bs: number[] = [];
    if (explicit) bs.push(...explicit);
    else for (let t = segSec!; t < lastT; t += segSec!) bs.push(t);
    const inWin = (t: number) => bs.some((b) => Math.abs(t - b) <= win);
    const stat = (want: boolean, lo = -Infinity, hi = Infinity) => {
      let rc = 0;
      let mt = 0;
      let ok = 0;
      for (let i = 0; i < n; i++) {
        const ti = al.ref.time[i];
        if (ti < lo || ti >= hi || (lo === -Infinity && inWin(ti) !== want)) continue;
        rc++;
        const j = al.matchedHyp[i];
        if (j < 0) continue;
        mt++;
        if (map[ids.get(al.ref.spk[al.ref.utt[i]])!] === al.hyp.spk[al.hyp.utt[j]]) ok++;
      }
      return { refChars: rc, matched: mt, coverage: ratio(mt, rc), speakerAccuracy: mt ? ok / mt : null };
    };
    const side = (a: number, b: number): SideStat => {
      const x = stat(true, a, b);
      return { refChars: x.refChars, coverage: x.coverage, speakerAccuracy: x.speakerAccuracy };
    };
    boundary = {
      boundaries: bs,
      perBoundary: bs.map((at) => ({ at, before: side(at - win, at), after: side(at, at + win) })),
      windowSec: win, boundary: stat(true), interior: stat(false),
    };

    // Label drift per segment.
    const edges = explicit ? [0, ...bs, Math.max(lastT, bs.length ? bs[bs.length - 1] : 0) + 1] : null;
    const segCount = edges ? edges.length - 1 : Math.max(1, Math.ceil(lastT / segSec!));
    const minChars = opts.driftMinChars ?? 100;
    const segs: SegmentDrift[] = [];
    const seenLabels = new Set<string>();
    const earlier: Record<string, string> = {}; // ref -> dominant label seen so far (first segment where it had enough chars)
    for (let s = 0; s < segCount; s++) {
      const from = edges ? edges[s] : s * segSec!;
      const to = edges ? edges[s + 1] : (s + 1) * segSec!;
      const st = table(al, ids, (i) => al.ref.time[i] >= from && al.ref.time[i] < to);
      const sm = assign(st, refIds);
      const permuted: SegmentDrift['permuted'] = [];
      const newLabel: SegmentDrift['newLabelForExisting'] = [];
      let tot = 0;
      for (const r of refIds) {
        const row = st[r] ?? {};
        const rt = Object.values(row).reduce((x, y) => x + y, 0);
        tot += rt;
        if (rt < minChars) continue;
        const segLabel = sm[r];
        if (segLabel && segLabel !== map[r]) permuted.push({ ref: r, globalLabel: map[r], segmentLabel: segLabel });
        const dom = argmaxRow(row);
        if (dom && !seenLabels.has(dom) && earlier[r] && earlier[r] !== dom) newLabel.push({ label: dom, ref: r, earlierLabel: earlier[r] });
        if (dom && !earlier[r]) earlier[r] = dom;
      }
      for (const r of refIds) for (const [l, c] of Object.entries(st[r] ?? {})) if (c >= 20) seenLabels.add(l);
      segs.push({ segment: s, fromSec: from, toSec: to, matchedChars: tot, permuted, newLabelForExisting: newLabel });
    }
    drift = {
      segments: segs,
      permutedSegments: segs.filter((x) => x.permuted.length).length,
      newLabelSegments: segs.filter((x) => x.newLabelForExisting.length).length,
    };
  }

  return {
    refChars: n,
    hypChars: m,
    matchedChars: matched,
    coverage: ratio(matched, n),
    precision: ratio(matched, m),
    speakerAccuracy: ratio(correct, matched),
    macroSpeakerAccuracy: (() => {
      const v = Object.values(perSpeakerAccuracy).filter((x): x is number => x !== null);
      return v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0;
    })(),
    macroSpeakerAccuracyMin50: (() => {
      const v = refIds.filter((r) => (refSpeakerChars[r] ?? 0) >= 50).map((r) => perSpeakerAccuracy[r]).filter((x): x is number => x !== null);
      return v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0;
    })(),
    mergedSpeakerAccuracy: ratio(mergedOk, matched),
    labelPurity,
    minLabelPurity: bigPurities.length ? Math.min(...bigPurities) : null,
    mapping: { map, unmappedHypLabels: unmapped },
    refSpeakerChars,
    confusion: tab,
    perSpeakerAccuracy,
    splits,
    merges,
    omissions: { unit: 'sentence', threshold: thr, all, short: sh, long: lg, utterances: ut },
    boundary,
    drift,
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------

export interface Stat {
  mean: number;
  min: number;
  max: number;
  stddev: number;
}
export function describe(xs: number[]): Stat {
  const n = xs.length;
  const mean = n ? xs.reduce((a, b) => a + b, 0) / n : 0;
  const sd = n > 1 ? Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : 0;
  return { mean, min: n ? Math.min(...xs) : 0, max: n ? Math.max(...xs) : 0, stddev: sd };
}

export interface PairAgreement {
  a: number;
  b: number;
  commonChars: number;
  /** Chars (aligned to the reference in both runs) that both runs attribute to the same reference speaker via their own mapping. */
  mappedAgreement: number;
  /** Same, comparing the raw hypothesis labels (low when the label numbering differs between runs). */
  rawLabelAgreement: number;
}

export interface MultiEval {
  runs: RunEval[];
  stability: Record<string, Stat>;
  pairs: PairAgreement[];
}

export function evaluateRuns(refUtts: Utterance[], hyps: Utterance[][], opts: EvalOptions = {}): MultiEval {
  const aligns = hyps.map((h) => alignTranscripts(refUtts, h, opts));
  const runs = hyps.map((h, k) => evaluateRun(refUtts, h, opts, aligns[k]));
  const pick: Record<string, (r: RunEval) => number | null> = {
    speakerAccuracy: (r) => r.speakerAccuracy,
    macroSpeakerAccuracy: (r) => r.macroSpeakerAccuracy,
    macroSpeakerAccuracyMin50: (r) => r.macroSpeakerAccuracyMin50,
    mergedSpeakerAccuracy: (r) => r.mergedSpeakerAccuracy,
    minLabelPurity: (r) => r.minLabelPurity,
    coverage: (r) => r.coverage,
    precision: (r) => r.precision,
    omittedSentenceShare: (r) => r.omissions.all.share,
    omittedShortShare: (r) => r.omissions.short.share,
    omittedLongShare: (r) => r.omissions.long.share,
    boundarySpeakerAccuracy: (r) => r.boundary?.boundary.speakerAccuracy ?? null,
    interiorSpeakerAccuracy: (r) => r.boundary?.interior.speakerAccuracy ?? null,
    boundaryCoverage: (r) => r.boundary?.boundary.coverage ?? null,
    interiorCoverage: (r) => r.boundary?.interior.coverage ?? null,
    permutedSegments: (r) => r.drift?.permutedSegments ?? null,
  };
  const stability: Record<string, Stat> = {};
  for (const [k, f] of Object.entries(pick)) {
    const xs = runs.map(f).filter((x): x is number => x !== null);
    if (xs.length) stability[k] = describe(xs);
  }
  const ids = speakerIds(refUtts, !!opts.showNames);
  const pairs: PairAgreement[] = [];
  for (let a = 0; a < hyps.length; a++) {
    for (let b = a + 1; b < hyps.length; b++) {
      let common = 0;
      let mapped = 0;
      let raw = 0;
      const A = aligns[a];
      const B = aligns[b];
      const inv = (mp: Record<string, string | null>) => {
        const o = new Map<string, string>();
        for (const [r, l] of Object.entries(mp)) if (l) o.set(l, r);
        return o;
      };
      const ia = inv(runs[a].mapping.map);
      const ib = inv(runs[b].mapping.map);
      void ids;
      for (let i = 0; i < A.ref.chars.length; i++) {
        const ja = A.matchedHyp[i];
        const jb = B.matchedHyp[i];
        if (ja < 0 || jb < 0) continue;
        common++;
        const la = A.hyp.spk[A.hyp.utt[ja]];
        const lb = B.hyp.spk[B.hyp.utt[jb]];
        if (la === lb) raw++;
        const ra = ia.get(la) ?? `#a:${la}`;
        const rb = ib.get(lb) ?? `#b:${lb}`;
        if (ra === rb) mapped++;
      }
      pairs.push({ a, b, commonChars: common, mappedAgreement: ratio(mapped, common), rawLabelAgreement: ratio(raw, common) });
    }
  }
  return { runs, stability, pairs };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Completeness by position within a segment (condensation / late truncation).

export interface PositionBin {
  /** Position within the segment, as fractions [from, to). */
  from: number;
  to: number;
  refChars: number;
  hypChars: number;
  matchedChars: number;
  /** matched / refChars. */
  coverage: number;
  /** hypChars / refChars (below 1: thinner than the reference; compare early vs late bins). */
  hypPerRef: number;
}

/**
 * Splits every segment [startSec, endSec) into `bins` equal parts and sums reference chars, hypothesis chars and matched chars
 * over all segments per part. A late part clearly thinner than the early one signals condensation or truncation.
 */
export function positionProfile(
  ref: Utterance[],
  hyp: Utterance[],
  segments: Array<{ startSec: number; endSec: number }>,
  opts: EvalOptions = {},
  bins = 3,
): PositionBin[] {
  const al = alignTranscripts(ref, hyp, opts);
  const out: PositionBin[] = Array.from({ length: bins }, (_, b) => ({ from: b / bins, to: (b + 1) / bins, refChars: 0, hypChars: 0, matchedChars: 0, coverage: 0, hypPerRef: 0 }));
  const binOf = (t: number): { b: number } | null => {
    for (const s of segments) {
      if (t >= s.startSec && t < s.endSec) return { b: Math.min(bins - 1, Math.floor(((t - s.startSec) / (s.endSec - s.startSec)) * bins)) };
    }
    return null;
  };
  for (let i = 0; i < al.ref.chars.length; i++) {
    const p = binOf(al.ref.time[i]);
    if (!p) continue;
    out[p.b].refChars++;
    if (al.matchedHyp[i] >= 0) out[p.b].matchedChars++;
  }
  for (let j = 0; j < al.hyp.chars.length; j++) {
    const p = binOf(al.hyp.time[j]);
    if (p) out[p.b].hypChars++;
  }
  for (const b of out) {
    b.coverage = ratio(b.matchedChars, b.refChars);
    b.hypPerRef = ratio(b.hypChars, b.refChars);
  }
  return out;
}
