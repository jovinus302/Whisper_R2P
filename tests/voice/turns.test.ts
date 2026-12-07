import { describe, expect, it } from 'vitest';
import { buildUnits, round2, type VoiceUtt } from '../../src/voice/turns';
import { ahc, maxAssignment } from '../../src/voice/unify';

const u = (seg: number, i: number, g: number, end: number, lab: string, lead = false): VoiceUtt => ({ seg, i, g, end, lead, lab, n: 10 });

describe('round2 (Python round half to even on exact ties)', () => {
  it('rounds like Python', () => {
    expect(round2(12.125)).toBe(12.12);
    expect(round2(12.375)).toBe(12.38);
    expect(round2(0.625)).toBe(0.62);
    expect(round2(3.14159)).toBe(3.14);
    expect(round2(10)).toBe(10);
  });
});

describe('buildUnits', () => {
  it('merges same-label neighbours up to UNIT_MAX, excludes lead-overlap, builds a centred chunk', () => {
    const units = buildUnits([u(0, 0, 0, 5, 'A'), u(0, 1, 5, 10, 'A'), u(0, 2, 10, 12, 'B', true), u(0, 3, 12, 20, 'A'), u(0, 4, 20, 40, 'A')]);
    expect(units.map((x) => x.utts.map((y) => y.i))).toEqual([[0, 1], [3], [4]]);
    expect(units[0].chunk).toEqual([1, 9]);
  });
  it('gives no chunk to short windows and splits segments', () => {
    const units = buildUnits([u(0, 0, 0, 1.8, 'A'), u(1, 0, 0, 30, 'A')]);
    expect(units.length).toBe(2);
    expect(units[0].chunk).toBeNull();
    expect(units[1].chunk).toEqual([11, 19]);
  });
});

describe('maxAssignment', () => {
  it('matches brute force on random rectangular matrices', () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    const perms = (n: number): number[][] => (n === 0 ? [[]] : perms(n - 1).flatMap((p) => Array.from({ length: n }, (_, k) => [...p.slice(0, k), n - 1, ...p.slice(k)])));
    for (let t = 0; t < 40; t++) {
      const nr = 1 + Math.floor(rnd() * 5);
      const nc = 1 + Math.floor(rnd() * 5);
      const M = Array.from({ length: nr }, () => Array.from({ length: nc }, () => Math.floor(rnd() * 20)));
      const n = Math.max(nr, nc);
      let best = 0;
      for (const p of perms(n)) {
        let s = 0;
        for (let i = 0; i < nr; i++) if (p[i] < nc) s += M[i][p[i]];
        best = Math.max(best, s);
      }
      expect(maxAssignment(M)).toBe(best);
    }
  });
});

describe('ahc', () => {
  it('merges close vectors only and numbers clusters by first member', () => {
    const v = [[1, 0], [0.99, 0.141], [0, 1], [0.1, 0.995]].map((x) => {
      const n = Math.hypot(x[0], x[1]);
      return [x[0] / n, x[1] / n];
    });
    expect(ahc(v, 0.2)).toEqual([0, 0, 1, 1]);
    expect(ahc(v, 0.001)).toEqual([0, 1, 2, 3]);
  });
});
