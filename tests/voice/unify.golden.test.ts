import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { P3, type VoiceParams } from '../../src/voice/params';
import { buildUnits, type VoiceUtt } from '../../src/voice/turns';
import { unify, utteranceKey } from '../../src/voice/unify';

// Golden cases produced by the Python reference (scripts/voice/v3ref.py).
//  - tests/voice/golden/*.json: SYNTHETIC cases (scripts/voice/make-synth-golden.py), committed.
//  - R2P_VOICE_GOLDEN_DIR: optional directory of private golden files (same format, e.g. exported from real meetings).
//    They hold voice embeddings of real people, must never be committed, and the suite skips them when unset.
interface Golden {
  params: VoiceParams;
  utterances: VoiceUtt[];
  units: { id: number; seg: number; lab: string; start: number; end: number; chunk: [number, number] | null; utts: number[] }[];
  embeddings: Record<string, number[]>;
  expected: { status: string; reason: string | null; stats: Record<string, number>; labels: [number, number, string][] | null };
}

function load(dir: string): [string, Golden][] {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => [f, JSON.parse(readFileSync(join(dir, f), 'utf8')) as Golden]);
}

function check(g: Golden): void {
  const units = buildUnits(g.utterances, g.params);
  expect(units.length).toBe(g.units.length);
  units.forEach((u, k) => {
    const e = g.units[k];
    expect([u.id, u.seg, u.lab, u.utts.map((x) => x.i)]).toEqual([e.id, e.seg, e.lab, e.utts]);
    expect(Math.abs(u.start - e.start)).toBeLessThan(1e-6);
    expect(Math.abs(u.end - e.end)).toBeLessThan(1e-6);
    if (e.chunk === null) expect(u.chunk).toBeNull();
    else {
      expect(u.chunk).not.toBeNull();
      expect(Math.abs(u.chunk![0] - e.chunk[0])).toBeLessThan(1e-6);
      expect(Math.abs(u.chunk![1] - e.chunk[1])).toBeLessThan(1e-6);
    }
  });
  const emb = new Map<number, number[]>(Object.entries(g.embeddings).map(([k, v]) => [Number(k), v]));
  const r = unify(g.utterances, units, emb, g.params);
  expect(r.status).toBe(g.expected.status);
  expect(r.reason).toBe(g.expected.reason);
  expect(Object.keys(r.stats).sort()).toEqual(Object.keys(g.expected.stats).sort());
  for (const [k, v] of Object.entries(g.expected.stats)) {
    expect(Math.abs((r.stats as Record<string, number>)[k] - v), `stat ${k}`).toBeLessThan(1e-6);
  }
  if (g.expected.labels === null) expect(r.labels).toBeNull();
  else {
    expect(r.labels).not.toBeNull();
    expect(r.labels!.size).toBe(g.expected.labels.length);
    for (const [seg, i, lab] of g.expected.labels) expect(r.labels!.get(utteranceKey(seg, i))).toBe(lab);
  }
}

const synth = load(join(__dirname, 'golden'));
describe('voice unifier golden (synthetic)', () => {
  it('has the expected path coverage', () => {
    const got = new Map<string, number>();
    for (const [, g] of synth) {
      const k = `${g.expected.status}:${g.expected.reason ?? ''}`;
      got.set(k, (got.get(k) ?? 0) + 1);
    }
    expect([...got.keys()].sort()).toEqual([
      'applied:',
      'kept-model:consistent',
      'skipped:coverage',
      'skipped:few-long',
      'skipped:low-separation',
      'skipped:not-separable',
      'skipped:too-many-speakers',
    ]);
  });
  for (const [f, g] of synth) it(`matches the Python reference: ${f}`, () => check(g));
  it('uses the default parameters unless a case overrides one', () => {
    for (const [, g] of synth) for (const k of Object.keys(P3)) expect(Object.keys(g.params)).toContain(k);
  });
});

const privateDir = process.env.R2P_VOICE_GOLDEN_DIR;
describe.skipIf(!privateDir || !existsSync(privateDir))('voice unifier golden (private, R2P_VOICE_GOLDEN_DIR)', () => {
  for (const [f, g] of privateDir && existsSync(privateDir) ? load(privateDir) : []) it(`matches the Python reference: ${f}`, () => check(g));
});
