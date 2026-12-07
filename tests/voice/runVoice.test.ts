import { describe, expect, it } from 'vitest';
import type { SegmentPlanItem } from '../../src/types';
import { collectUtterances, labelsUsed, runVoice, type VoicePart } from '../../src/voice/runVoice';
import { buildUnits } from '../../src/voice/turns';
import { fakeEmbedder, fakePcm, truthAt, uniqueText } from './synth';

const item = (index: number, startSec: number, endSec: number, leadOverlapSec = 0): SegmentPlanItem => ({
  index,
  startSec,
  endSec,
  leadOverlapSec,
  firstFrame: 0,
  lastFrame: 1,
});

/** Two 300 s parts with an utterance on the 1, 9, 17 ... grid; the second part's model labels are swapped. */
function parts(): VoicePart[] {
  const mk = (pos: number, start: number, end: number, lead: number, swap: boolean): VoicePart => {
    const it = item(pos, start, end, lead);
    const off = start - lead;
    const utterances = [];
    for (let t = Math.ceil((start - 1) / 8) * 8 + 1; t < end - 4; t += 8) {
      const k = truthAt(t - 1);
      utterances.push({ startSec: t - off, speaker: `화자${swap ? (k === 0 ? 2 : k === 1 ? 1 : 3) : k + 1}`, text: uniqueText() });
    }
    // an utterance inside the repeated lead of part 1
    if (lead > 0) utterances.unshift({ startSec: 0.5, speaker: '화자1', text: uniqueText() });
    return { pos, item: it, utterances };
  };
  return [mk(0, 0, 300, 0, false), mk(1, 300, 600, 3, true)];
}

describe('collectUtterances', () => {
  it('uses global times, caps spans, marks lead-overlap utterances and counts normalised characters', () => {
    const u = collectUtterances(parts());
    const first1 = u.find((x) => x.seg === 1 && x.i === 0)!;
    expect(first1.lead).toBe(true);
    expect(first1.g).toBeCloseTo(297.5, 5);
    const a = u.find((x) => x.seg === 0 && x.i === 0)!;
    expect(a.lead).toBe(false);
    expect(a.end - a.g).toBeLessThanOrEqual(8.0001);
    expect(a.n).toBe(30);
    const last = u.filter((x) => x.seg === 0).at(-1)!;
    expect(last.end).toBeLessThanOrEqual(300);
  });
  it('labelsUsed counts distinct model labels', () => {
    expect(labelsUsed(parts())).toBe(3);
  });
  it('units never include lead utterances', () => {
    const units = buildUnits(collectUtterances(parts()));
    expect(units.every((u) => u.utts.every((x) => !x.lead))).toBe(true);
  });
});

describe('runVoice', () => {
  const run = (o: Partial<Parameters<typeof runVoice>[1]> = {}) => runVoice(parts(), { embedder: fakeEmbedder(), pcm: fakePcm(), ...o });

  it('fixes the swapped labels of the second part and numbers speakers by first appearance', async () => {
    const r = await run();
    expect(r.status).toBe('applied');
    const ps = parts();
    const lab = r.labels!;
    ps.forEach((p) => {
      p.utterances.forEach((u, i) => {
        if (p.pos === 1 && i === 0) return; // lead utterance: takes the prior of its (segment, label)
        const k = truthAt(p.item.startSec - p.item.leadOverlapSec + u.startSec + 3);
        expect(lab[p.pos][i]).toBe(`화자${k + 1}`);
      });
    });
    expect(r.stats?.speakers).toBe(3);
    expect(r.stats?.embeddedSec).toBeGreaterThan(100);
  });

  it('reports progress for every unit', async () => {
    const seen: [number, number][] = [];
    await run({ onProgress: (d, t) => seen.push([d, t]) });
    expect(seen[0][0]).toBe(0);
    expect(seen.at(-1)![0]).toBe(seen.at(-1)![1]);
    expect(seen.length).toBe(seen[0][1] + 1);
  });

  it('cancel and skip stop early and say so', async () => {
    let n = 0;
    const c = await run({ cancelled: () => ++n > 4 });
    expect(c.status).toBe('cancelled');
    let m = 0;
    const s = await run({ skipped: () => ++m > 4 });
    expect(s).toEqual({ status: 'skipped', reason: 'user' });
  });

  it('an embedder error becomes failed with the reason; a stalled embed times out', async () => {
    const f = await run({ embedder: fakeEmbedder({ throwAt: 3 }) });
    expect(f).toEqual({ status: 'failed', reason: 'embedder crashed' });
    const st = await run({ embedder: fakeEmbedder({ delayMs: 200 }), stallMs: 20 });
    expect(st.status).toBe('failed');
    expect(st.reason).toMatch(/timed out/);
  });

  it('too little material is skipped by the guards, not failed', async () => {
    const tiny: VoicePart[] = [{ pos: 0, item: item(0, 0, 60), utterances: [{ startSec: 1, speaker: '화자1', text: uniqueText() }] }];
    const r = await runVoice(tiny, { embedder: fakeEmbedder(), pcm: fakePcm() });
    expect(r.status).toBe('skipped');
    expect(r.reason).toBe('few-long');
  });
});
