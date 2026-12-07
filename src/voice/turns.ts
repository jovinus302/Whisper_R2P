import { P3, type VoiceParams } from './params';

/** One transcript utterance as the unifier sees it (numbers and the model's own label only; no text). */
export interface VoiceUtt {
  seg: number; // part (segment) index
  i: number; // index within the part
  g: number; // global start, seconds
  end: number; // span end, seconds (next start in the part, capped)
  lead: boolean; // lead-overlap utterance: excluded from units
  lab: string; // model speaker label
  n: number; // normalised character count
}

export interface VoiceUnit {
  id: number;
  seg: number;
  lab: string;
  start: number;
  end: number;
  utts: VoiceUtt[];
  n: number;
  win: [number, number];
  chunk: [number, number] | null;
}

/** Python round(x, 2): correctly rounded decimal, exact ties to even (JS toFixed rounds ties up). */
export function round2(x: number): number {
  const s = x * 8;
  if (Number.isInteger(s) && Math.abs(s % 2) === 1) {
    const f = Math.floor(x * 100); // x*100 = f + 0.5 exactly
    return (f % 2 === 0 ? f : f + 1) / 100;
  }
  return Number(x.toFixed(2));
}

/** Per part, non-lead utterances in order; consecutive same-model-label utterances merge while the unit stays <= UNIT_MAX. */
export function buildUnits(utts: VoiceUtt[], P: VoiceParams = P3): VoiceUnit[] {
  const bySeg = new Map<number, VoiceUtt[]>();
  for (const u of utts) {
    const l = bySeg.get(u.seg);
    if (l) l.push(u);
    else bySeg.set(u.seg, [u]);
  }
  const units: VoiceUnit[] = [];
  for (const seg of [...bySeg.keys()].sort((a, b) => a - b)) {
    let cur: VoiceUnit | null = null;
    for (const u of [...bySeg.get(seg)!].sort((a, b) => a.i - b.i)) {
      if (u.lead) continue;
      if (cur && cur.lab === u.lab && u.end - cur.start <= P.UNIT_MAX) {
        cur.utts.push(u);
        cur.end = u.end;
        cur.n += u.n;
      } else {
        if (cur) units.push(cur);
        cur = { id: 0, seg, lab: u.lab, start: u.g, end: u.end, utts: [u], n: u.n, win: [0, 0], chunk: null };
      }
    }
    if (cur) units.push(cur);
  }
  units.forEach((x, k) => {
    x.id = k;
    const d = x.end - x.start;
    const m = d >= 3 ? 0.5 : 0.2;
    const a = x.start + m;
    const b = x.end - m;
    x.win = [a, b];
    if (b - a < P.MIN_EMB) {
      x.chunk = null;
    } else {
      const ln = Math.min(P.CHUNK, b - a);
      const c = (a + b) / 2;
      x.chunk = [round2(c - ln / 2), round2(c + ln / 2)];
    }
  });
  return units;
}
