import { describe, expect, it } from 'vitest';
import { inspectAudio, planSegments, releaseAudio } from '../../src/audio';
import type { AudioInfo, AudioSource } from '../../src/types';
import { TONE_SILENCES, buildMp4, fixtureSource } from './helpers';

const FD = 1024 / 48000;
const src = (blob: AudioSource['blob'], lastModified = 1): AudioSource => ({ blob, name: 'x.m4a', lastModified });
const BIG = { maxSegmentBytes: 1e12 };

/** Frame sizes: loud (300) with `quiet` second-ranges at size 10. */
function sizesWithQuiet(seconds: number, quiet: Array<[number, number]>): number[] {
  const n = Math.round((seconds * 48000) / 1024);
  return Array.from({ length: n }, (_, i) => {
    const t = i * FD;
    const q = quiet.some(([a, b]) => t >= a && t < b);
    return q ? 10 : 300 + ((i * 37) % 23);
  });
}

describe('planSegments', () => {
  it('is deterministic', async () => {
    const info = await inspectAudio(fixtureSource('tone-silence.m4a'));
    const opts = { maxSegmentSeconds: 10, maxSegmentBytes: 15_000_000, overlapSeconds: 3 };
    expect(planSegments(info, opts)).toEqual(planSegments(info, opts));
    // re-inspecting yields an identical plan too
    const info2 = await inspectAudio(fixtureSource('tone-silence.m4a'));
    expect(planSegments(info2, opts)).toEqual(planSegments(info, opts));
  });

  it('yields exactly one item without overlap when the recording fits', async () => {
    const info = await inspectAudio(fixtureSource('tone-silence.m4a'));
    const plan = planSegments(info, { maxSegmentSeconds: 900, maxSegmentBytes: 15_000_000, overlapSeconds: 3 });
    expect(plan.items).toHaveLength(1);
    const it0 = plan.items[0];
    expect(it0.leadOverlapSec).toBe(0);
    expect(it0.startSec).toBe(0);
    expect(it0.firstFrame).toBe(0);
    expect(it0.lastFrame).toBe(info.frameCount);
    expect(it0.endSec).toBeCloseTo(info.durationSec, 9);
    expect(plan.maxSegmentSeconds).toBe(900);
    expect(plan.overlapSeconds).toBe(3);
  });

  it('cuts at exact targets for flat (constant-size) frames; count and lengths follow the limits', async () => {
    const n = Math.round((600 * 48000) / 1024);
    const m = buildMp4({ frameSizes: new Array<number>(n).fill(333), constantStsz: true });
    const info = await inspectAudio(src(m.blob));
    const plan = planSegments(info, { maxSegmentSeconds: 100, maxSegmentBytes: 1e12, overlapSeconds: 3 });
    const dur = info.durationSec;
    expect(plan.items).toHaveLength(Math.ceil(dur / 100));
    plan.items.forEach((it, k) => {
      if (k > 0) expect(Math.abs(it.startSec - k * 100)).toBeLessThanOrEqual(FD);
      if (k < plan.items.length - 1) expect(it.endSec - it.startSec).toBeGreaterThan(100 - 2 * FD);
      expect(it.index).toBe(k);
    });
    expect(plan.items.at(-1)!.lastFrame).toBe(n);
  });

  it('derives the length from maxSegmentBytes when that is stricter', async () => {
    const n = Math.round((600 * 48000) / 1024);
    const m = buildMp4({ frameSizes: new Array<number>(n).fill(333), constantStsz: true });
    const info = await inspectAudio(src(m.blob));
    const maxSegmentBytes = 500_000;
    const segLen = Math.floor((0.8 * maxSegmentBytes) / info.bytesPerSecond);
    expect(segLen).toBeLessThan(100);
    const plan = planSegments(info, { maxSegmentSeconds: 900, maxSegmentBytes, overlapSeconds: 3 });
    expect(plan.items).toHaveLength(Math.ceil(info.durationSec / segLen));
    expect(Math.abs(plan.items[1].startSec - segLen)).toBeLessThanOrEqual(FD);
  });

  it('keeps first/last frames consistent and preserves the total frame count', async () => {
    const m = buildMp4({ frameSizes: sizesWithQuiet(600, [[95, 108]]) });
    const info = await inspectAudio(src(m.blob));
    const plan = planSegments(info, { maxSegmentSeconds: 100, ...BIG, overlapSeconds: 3 });
    let counted = 0;
    plan.items.forEach((it, k) => {
      const leadFrames = Math.round(it.leadOverlapSec / FD);
      expect(it.firstFrame + leadFrames).toBe(Math.round(it.startSec / FD));
      if (k === 0) expect(it.leadOverlapSec).toBe(0);
      else {
        expect(it.leadOverlapSec).toBeGreaterThanOrEqual(3);
        expect(it.leadOverlapSec).toBeLessThan(3 + FD);
        expect(it.firstFrame + leadFrames).toBe(plan.items[k - 1].lastFrame);
      }
      counted += it.lastFrame - it.firstFrame - leadFrames;
    });
    expect(counted).toBe(info.frameCount);
  });

  it('snaps cuts into quiet windows (synthetic frame sizes)', async () => {
    // target cuts at 100, 200, ...; quiet stretches near (not at) the targets
    const quiet: Array<[number, number]> = [[108, 112], [185, 190], [305, 309]];
    const m = buildMp4({ frameSizes: sizesWithQuiet(450, quiet) });
    const info = await inspectAudio(src(m.blob));
    const plan = planSegments(info, { maxSegmentSeconds: 100, ...BIG, overlapSeconds: 3 });
    const cuts = plan.items.slice(1).map((i) => i.startSec);
    expect(cuts).toHaveLength(4);
    expect(cuts[0]).toBeGreaterThanOrEqual(108.5 - 2 * FD);
    expect(cuts[0]).toBeLessThanOrEqual(111.5 + 2 * FD);
    expect(cuts[1]).toBeGreaterThanOrEqual(185.5 - 2 * FD);
    expect(cuts[1]).toBeLessThanOrEqual(189.5 + 2 * FD);
    expect(Math.abs(cuts[2] - 300)).toBeGreaterThan(0.1); // quiet at 305-309 is within +-30 s of 300
    expect(cuts[2]).toBeGreaterThanOrEqual(305.5 - 2 * FD);
    expect(cuts[2]).toBeLessThanOrEqual(308.5 + 2 * FD);
    // no quiet stretch near 400 -> within the VBR-ish noise the plan stays near the target (non-silent => flat fallback)
    expect(Math.abs(cuts[3] - 400)).toBeLessThanOrEqual(30);
  });

  it('lands cuts inside planted silences of the ffmpeg fixture', async () => {
    const info = await inspectAudio(fixtureSource('tone-silence.m4a'));
    const plan = planSegments(info, { maxSegmentSeconds: 10, maxSegmentBytes: 15_000_000, overlapSeconds: 1 });
    expect(plan.items.length).toBeGreaterThanOrEqual(3);
    const cuts = plan.items.slice(1, 3).map((i) => i.startSec);
    TONE_SILENCES.forEach(([a, b], k) => {
      // the chosen 1 s window must lie (almost) entirely inside the silence
      expect(cuts[k]).toBeGreaterThanOrEqual(a + 0.5 - 0.15);
      expect(cuts[k]).toBeLessThanOrEqual(b - 0.5 + 0.15);
    });
  });

  it('rejects an AudioInfo whose table is not cached, and after releaseAudio', async () => {
    const info = await inspectAudio(fixtureSource('tone-silence.m4a'));
    const opts = { maxSegmentSeconds: 10, maxSegmentBytes: 15_000_000, overlapSeconds: 1 };
    releaseAudio(info);
    expect(() => planSegments(info, opts)).toThrow('inspectAudio를 다시 호출');
    const fake: AudioInfo = { ...info, fingerprint: 'deadbeef' };
    expect(() => planSegments(fake, opts)).toThrow('inspectAudio를 다시 호출');
  });

  it('splits a >2 h recording automatically with default limits', async () => {
    const n = Math.round((2.5 * 3600 * 48000) / 1024);
    const m = buildMp4({ frameSizes: new Array<number>(n).fill(341), moovAtEnd: true });
    const info = await inspectAudio(src(m.blob));
    const plan = planSegments(info, { maxSegmentSeconds: 900, maxSegmentBytes: 15_000_000, overlapSeconds: 3 });
    const segLen = Math.min(900, Math.floor((0.8 * 15_000_000) / info.bytesPerSecond));
    expect(plan.items).toHaveLength(Math.ceil(info.durationSec / segLen));
    expect(plan.items.length).toBeGreaterThan(10);
    for (const it of plan.items) {
      const bytes = (it.lastFrame - it.firstFrame) * (341 + 7);
      expect(bytes).toBeLessThan(15_000_000);
    }
  });
});
