// Voice unifier v3: line-by-line port of the Python reference (unify in v3ref.py). Pure and deterministic:
// ties resolve to the lower index. Embeddings are supplied by the caller (never stored here).
import { P3, type VoiceParams } from './params';
import type { VoiceUnit, VoiceUtt } from './turns';

export type UnifyStatus = 'applied' | 'kept-model' | 'skipped';
export interface UnifyStats {
  units?: number;
  long?: number;
  mnn?: number;
  tau?: number;
  sep?: number;
  speakers?: number;
  agree?: number;
  vp?: number;
}
export interface UnifyResult {
  status: UnifyStatus;
  reason: string | null;
  /** `${seg}:${i}` -> "V1".."VK" (numbered by first appearance); only when status is 'applied'. */
  labels: Map<string, string> | null;
  stats: UnifyStats;
}

export const utteranceKey = (seg: number, i: number): string => `${seg}:${i}`;

function round4(x: number): number {
  return Math.round(x * 1e4) / 1e4; // stats only
}

function dot(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let s = 0;
  for (let k = 0; k < a.length; k++) s += a[k] * b[k];
  return s;
}

function normalised(sum: number[]): number[] {
  let n = 0;
  for (const v of sum) n += v * v;
  n = Math.sqrt(n);
  return sum.map((v) => v / n);
}

/** Average-linkage AHC on cosine distance; merge while the closest pair is < tau; ties -> lowest row-major index. */
export function ahc(V: ArrayLike<number>[], tau: number): number[] {
  const n = V.length;
  const D: Float64Array[] = [];
  for (let a = 0; a < n; a++) {
    const row = new Float64Array(n);
    for (let b = 0; b < n; b++) row[b] = a === b ? Infinity : 1 - dot(V[a], V[b]);
    D.push(row);
  }
  const size = new Array<number>(n).fill(1);
  const alive = new Array<boolean>(n).fill(true);
  const mem = new Map<number, number[]>();
  for (let i = 0; i < n; i++) mem.set(i, [i]);
  let left = n;
  while (left > 1) {
    let best = Infinity;
    let ba = -1;
    let bb = -1;
    for (let a = 0; a < n; a++) {
      if (!alive[a]) continue;
      for (let b = a + 1; b < n; b++) {
        if (alive[b] && D[a][b] < best) {
          best = D[a][b];
          ba = a;
          bb = b;
        }
      }
    }
    if (ba < 0 || !(best < tau)) break;
    const a = ba;
    const b = bb;
    const na = size[a];
    const nb = size[b];
    for (let k = 0; k < n; k++) {
      if (k === a || k === b || !alive[k]) continue;
      const v = (D[a][k] * na + D[b][k] * nb) / (na + nb);
      D[a][k] = v;
      D[k][a] = v;
    }
    alive[b] = false;
    for (let k = 0; k < n; k++) {
      D[b][k] = Infinity;
      D[k][b] = Infinity;
    }
    size[a] = na + nb;
    mem.get(a)!.push(...mem.get(b)!);
    mem.delete(b);
    left--;
  }
  const lab = new Array<number>(n).fill(0);
  const groups = [...mem.values()].sort((x, y) => Math.min(...x) - Math.min(...y));
  groups.forEach((m, c) => m.forEach((i) => (lab[i] = c)));
  return lab;
}

/** Maximum-weight assignment (Hungarian) on a rectangular non-negative matrix; returns the total matched weight. */
export function maxAssignment(M: number[][]): number {
  const nr = M.length;
  const nc = nr ? M[0].length : 0;
  const n = Math.max(nr, nc);
  if (n === 0) return 0;
  let big = 0;
  for (const r of M) for (const v of r) big = Math.max(big, v);
  // minimise cost = big - weight on a padded square matrix (1-based potentials)
  const cost = (i: number, j: number): number => (i < nr && j < nc ? big - M[i][j] : big);
  const u = new Array<number>(n + 1).fill(0);
  const v = new Array<number>(n + 1).fill(0);
  const p = new Array<number>(n + 1).fill(0);
  const way = new Array<number>(n + 1).fill(0);
  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Array<number>(n + 1).fill(Infinity);
    const used = new Array<boolean>(n + 1).fill(false);
    do {
      used[j0] = true;
      const i0 = p[j0];
      let delta = Infinity;
      let j1 = 0;
      for (let j = 1; j <= n; j++) {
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
      for (let j = 0; j <= n; j++) {
        if (used[j]) {
          u[p[j]] += delta;
          v[j] -= delta;
        } else minv[j] -= delta;
      }
      j0 = j1;
    } while (p[j0] !== 0);
    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0 !== 0);
  }
  let total = 0;
  for (let j = 1; j <= n; j++) {
    const i = p[j] - 1;
    if (i < nr && j - 1 < nc) total += M[i][j - 1];
  }
  return total;
}

type Spk = string; // "0,q" big cluster q; "1,q" small cluster kept separate

const spkOrder = (a: Spk, b: Spk): number => {
  const [a0, a1] = a.split(',').map(Number);
  const [b0, b1] = b.split(',').map(Number);
  return a0 - b0 || a1 - b1;
};

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function mean(xs: number[]): number {
  return xs.reduce((s, v) => s + v, 0) / xs.length;
}

/** emb: unit id -> L2-normalised vector, for units that have a chunk. */
export function unify(utts: VoiceUtt[], units: VoiceUnit[], emb: Map<number, ArrayLike<number>>, P: VoiceParams = P3): UnifyResult {
  const st: UnifyStats = {};
  const done = (status: UnifyStatus, reason: string | null = null, labels: Map<string, string> | null = null): UnifyResult => ({
    status,
    reason,
    labels,
    stats: st,
  });
  const clen = (u: VoiceUnit): number => u.chunk![1] - u.chunk![0];
  const L = units.filter((u) => emb.has(u.id) && u.chunk && clen(u) >= P.LONG - 1e-6);
  const nonlead = utts.filter((u) => !u.lead).reduce((s, u) => s + u.n, 0);
  st.units = units.length;
  st.long = L.length;
  if (L.length < P.MIN_LONG) return done('skipped', 'few-long');
  if (L.reduce((s, u) => s + u.n, 0) < P.MIN_LONG_COVER * nonlead) return done('skipped', 'coverage');
  const E: ArrayLike<number>[] = L.map((u) => emb.get(u.id)!);
  const w = L.map(clen);
  const nL = L.length;
  const S: Float64Array[] = E.map((a) => Float64Array.from(E, (b) => dot(a, b)));
  const k = Math.min(P.NNK, nL - 1);
  const nn = S.map((row, a) => {
    const others = Array.from(row)
      .filter((_, b) => b !== a)
      .sort((x, y) => x - y);
    return mean(others.slice(others.length - k));
  });
  const mnn = median(nn);
  st.mnn = round4(mnn);
  if (mnn < P.MNN_MIN) return done('skipped', 'not-separable');
  const tau = Math.min(P.TAU_MAX, Math.max(P.TAU_MIN, 1 - P.ALPHA * mnn));
  st.tau = round4(tau);
  const singleSim = P.SINGLE_REL * mnn;
  const ovr = P.OVR_REL * mnn;
  const c = ahc(E, tau);
  const K = Math.max(...c) + 1;
  const sec = new Array<number>(K).fill(0);
  c.forEach((q, j) => (sec[q] += w[j]));
  const cen = (idx: number[]): number[] => {
    const v = new Array<number>(E[0].length).fill(0);
    for (const j of idx) for (let d = 0; d < v.length; d++) v[d] += E[j][d];
    return normalised(v);
  };
  const members = (q: number): number[] => c.flatMap((x, j) => (x === q ? [j] : []));
  let big: number[] = [];
  for (let q = 0; q < K; q++) if (sec[q] >= P.MINSPK) big.push(q);
  if (!big.length) big = [sec.indexOf(Math.max(...sec))];
  const C = new Map<number, number[]>();
  for (const q of big) C.set(q, cen(members(q)));
  const spk = new Map<number, Spk>(); // unit id -> speaker key
  for (let q = 0; q < K; q++) {
    const idx = members(q);
    let tgt: Spk;
    if (big.includes(q)) tgt = `0,${q}`;
    else {
      const v = cen(idx);
      let bq = big[0];
      let bs = -Infinity;
      for (const b of big) {
        const s = dot(v, C.get(b)!);
        if (s > bs) {
          bs = s;
          bq = b;
        }
      }
      tgt = bs >= singleSim ? `0,${bq}` : `1,${q}`;
    }
    for (const j of idx) spk.set(L[j].id, tgt);
  }
  const allsp = [...new Set(spk.values())].sort(spkOrder);
  const Cs = new Map<Spk, number[]>();
  for (const s of allsp) Cs.set(s, cen(L.flatMap((u, j) => (spk.get(u.id) === s ? [j] : []))));
  const arr = L.map((u) => allsp.indexOf(spk.get(u.id)!));
  const cnt = allsp.map((_, si) => arr.filter((x) => x === si).length);
  const multi = allsp.map((_, si) => si).filter((si) => cnt[si] >= 2);
  if (multi.length >= 2) {
    const idxOf = (si: number): number[] => arr.flatMap((x, j) => (x === si ? [j] : []));
    const wis = multi.map((si) => {
      const ix = idxOf(si);
      const vals: number[] = [];
      for (let a = 0; a < ix.length; a++) for (let b = a + 1; b < ix.length; b++) vals.push(S[ix[a]][ix[b]]);
      return mean(vals);
    });
    const bes: number[] = [];
    for (let x = 0; x < multi.length; x++) {
      for (let y = x + 1; y < multi.length; y++) {
        const vals: number[] = [];
        for (const a of idxOf(multi[x])) for (const b of idxOf(multi[y])) vals.push(S[a][b]);
        bes.push(mean(vals));
      }
    }
    const wi = mean(wis);
    const be = mean(bes);
    st.sep = round4(wi - be);
    if (wi - be < P.SEP_MIN) return done('skipped', 'low-separation');
  }
  // label prior: speaker holding most chars of long units with the same (segment, model label) near the unit
  const key2 = (seg: number, lab: string): string => `${seg}\u0000${lab}`;
  const byg = new Map<string, { s: number; n: number; sp: Spk }[]>();
  const segall = new Map<number, Map<Spk, number>>();
  for (const u of L) {
    const sp = spk.get(u.id)!;
    const k2 = key2(u.seg, u.lab);
    if (!byg.has(k2)) byg.set(k2, []);
    byg.get(k2)!.push({ s: u.start, n: u.n, sp });
    if (!segall.has(u.seg)) segall.set(u.seg, new Map());
    const m = segall.get(u.seg)!;
    m.set(sp, (m.get(sp) ?? 0) + u.n);
  }
  const top = (cc: Map<Spk, number>): Spk => [...cc.entries()].sort((a, b) => b[1] - a[1] || spkOrder(a[0], b[0]))[0][0];
  const prior = (seg: number, labl: string, t: number): Spk | null => {
    const es = byg.get(key2(seg, labl)) ?? [];
    const cc = new Map<Spk, number>();
    for (const e of es) if (Math.abs(e.s - t) <= P.WIN) cc.set(e.sp, (cc.get(e.sp) ?? 0) + e.n);
    if (!cc.size) for (const e of es) cc.set(e.sp, (cc.get(e.sp) ?? 0) + e.n);
    return cc.size ? top(cc) : null;
  };
  const fallbackSeg = (seg: number): Spk => {
    const m = segall.get(seg);
    return m && m.size ? top(m) : allsp[0];
  };
  const lab = new Map<string, Spk>();
  for (const u of units) {
    let s: Spk | null;
    const own = spk.get(u.id);
    if (own !== undefined) s = own;
    else {
      const p = prior(u.seg, u.lab, u.start);
      s = p;
      if (emb.has(u.id) && u.chunk && clen(u) >= P.OVR_MIN) {
        const v = emb.get(u.id)!;
        const sims = new Map<Spk, number>(allsp.map((x) => [x, dot(v, Cs.get(x)!)]));
        let b = allsp[0];
        for (const x of allsp) if (sims.get(x)! > sims.get(b)!) b = x;
        if (p === null || sims.get(b)! - sims.get(p)! >= ovr) s = b;
      }
      if (s === null) s = fallbackSeg(u.seg);
    }
    for (const x of u.utts) lab.set(utteranceKey(x.seg, x.i), s);
  }
  for (const x of utts) {
    if (x.lead) {
      const p = prior(x.seg, x.lab, x.g);
      lab.set(utteranceKey(x.seg, x.i), p !== null ? p : fallbackSeg(x.seg));
    }
  }
  const segLabs = new Map<number, Set<string>>();
  for (const x of utts) {
    if (!segLabs.has(x.seg)) segLabs.set(x.seg, new Set());
    segLabs.get(x.seg)!.add(x.lab);
  }
  const maxlab = Math.max(1, ...[...segLabs.values()].map((s) => s.size));
  const nsp = new Set(lab.values()).size;
  st.speakers = nsp;
  if (nsp > Math.max(P.MAX_SPK_ABS, 2 * maxlab)) return done('skipped', 'too-many-speakers');
  // do-no-harm gate
  const cA = new Map<string, Map<string, number>>(); // model label -> voice speaker -> chars
  const byv = new Map<string, Map<string, number>>(); // voice speaker -> model label -> chars
  for (const x of utts) {
    if (x.lead) continue;
    const v = lab.get(utteranceKey(x.seg, x.i))!;
    if (!cA.has(x.lab)) cA.set(x.lab, new Map());
    cA.get(x.lab)!.set(v, (cA.get(x.lab)!.get(v) ?? 0) + x.n);
    if (!byv.has(v)) byv.set(v, new Map());
    byv.get(v)!.set(x.lab, (byv.get(v)!.get(x.lab) ?? 0) + x.n);
  }
  const rows = [...cA.keys()].sort();
  const cols = [...byv.keys()].sort();
  const M = rows.map((r) => cols.map((cc) => cA.get(r)!.get(cc) ?? 0));
  const total = M.reduce((s, r) => s + r.reduce((a, b) => a + b, 0), 0);
  const agree = maxAssignment(M) / Math.max(1e-9, total);
  let vpNum = 0;
  let vpDen = 0;
  for (const cc of byv.values()) {
    vpNum += Math.max(...cc.values());
    for (const v of cc.values()) vpDen += v;
  }
  const vp = vpNum / Math.max(1, vpDen);
  st.agree = round4(agree);
  st.vp = round4(vp);
  if (agree >= P.AGREE && vp >= P.VPG) return done('kept-model', 'consistent');
  const order = [...utts].sort((a, b) => a.g - b.g || a.seg - b.seg || a.i - b.i);
  const remap = new Map<Spk, number>();
  for (const x of order) {
    const v = lab.get(utteranceKey(x.seg, x.i))!;
    if (!remap.has(v)) remap.set(v, remap.size + 1);
  }
  const out = new Map<string, string>();
  for (const [key, v] of lab) out.set(key, `V${remap.get(v)}`);
  return done('applied', null, out);
}
