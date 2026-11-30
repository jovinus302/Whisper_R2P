import { describe, expect, it } from 'vitest';
import {
  GATEWAY_MAX_SEGMENT_BYTES,
  findQuietCut,
  inspectAudio,
  isFlatRecording,
  planSegments,
  quietShare,
  releaseAudio,
  segmentByteLength,
  splitPlanItem,
} from '../../src/audio';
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

  it('never stretches a byte-limited plan past the byte budget, even to fold a tiny last segment', async () => {
    const maxSegmentBytes = 500_000;
    const probe = buildMp4({ frameSizes: new Array<number>(Math.round((100 * 48000) / 1024)).fill(333), constantStsz: true });
    const bps = (await inspectAudio(src(probe.blob))).bytesPerSecond;
    const byBytes = Math.floor((0.8 * maxSegmentBytes) / bps);
    // duration = 3 full segments + 20 s: the last one is tiny and stretching the others by 20 s / 3 would exceed byBytes
    const n = Math.round(((3 * byBytes + 20) * 48000) / 1024);
    const info = await inspectAudio(src(buildMp4({ frameSizes: new Array<number>(n).fill(333), constantStsz: true }).blob));
    const plan = planSegments(info, { maxSegmentSeconds: 900, maxSegmentBytes, overlapSeconds: 3 });
    expect(plan.items).toHaveLength(4);
    for (const it of plan.items) expect((it.endSec - it.startSec) * bps).toBeLessThanOrEqual(0.8 * maxSegmentBytes + 2 * bps * FD);
  });

  it('still folds a tiny last segment when the plan is limited by seconds and the stretch stays within 10 %', async () => {
    const n = Math.round(((3 * 100 + 20) * 48000) / 1024);
    const info = await inspectAudio(src(buildMp4({ frameSizes: new Array<number>(n).fill(333), constantStsz: true }).blob));
    const plan = planSegments(info, { maxSegmentSeconds: 100, ...BIG, overlapSeconds: 3 });
    expect(plan.items).toHaveLength(3);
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

/** A recording of the given length whose frame sizes follow `sizeAt(second)`. */
async function recording(seconds: number, sizeAt: (t: number) => number): Promise<AudioInfo> {
  const n = Math.round((seconds * 48000) / 1024);
  const m = buildMp4({ frameSizes: Array.from({ length: n }, (_, i) => sizeAt(i * FD) + ((i * 37) % 11)) });
  return inspectAudio(src(m.blob, Math.floor(Math.random() * 1e9)));
}

describe('planSegments: last segment and limits', () => {
  it('avoids a tiny last segment (905 s at 900 s gives one, 1000 s gives two)', async () => {
    const opts = { maxSegmentSeconds: 900, maxSegmentBytes: 1e12, overlapSeconds: 3 };
    const a = await recording(905, () => 300);
    expect(planSegments(a, opts).items).toHaveLength(1);
    const b = await recording(1000, () => 300);
    expect(planSegments(b, opts).items).toHaveLength(2);
    const c = await recording(1800 + 50, () => 300);
    const items = planSegments(c, opts).items;
    expect(items).toHaveLength(2);
    expect(items.at(-1)!.endSec - items.at(-1)!.startSec).toBeLessThanOrEqual(1.1 * 900 + 2);
  });

  it('keeps the count when folding the last segment would stretch it by more than 10 %', async () => {
    const opts = { maxSegmentSeconds: 100, maxSegmentBytes: 1e12, overlapSeconds: 3 };
    const info = await recording(215, () => 300); // 100 + 100 + 15: 107.5 per segment would be +7.5 %
    expect(planSegments(info, opts).items).toHaveLength(2);
    const info2 = await recording(255, () => 300); // 100 + 100 + 55 -> 127.5 per segment is too long
    expect(planSegments(info2, opts).items).toHaveLength(3);
  });

  it('exposes the gateway byte clamp used by the pipeline', () => {
    expect(GATEWAY_MAX_SEGMENT_BYTES).toBe(24_000_000);
  });
});

describe('findQuietCut', () => {
  it('picks the quiet window and falls back to the target for flat data', () => {
    const sizes = Array.from({ length: 400 }, (_, i) => (i >= 200 && i < 260 ? 5 : 300));
    const cut = findQuietCut(sizes, 150, 100, 300, 47);
    expect(cut).toBeGreaterThanOrEqual(215);
    expect(cut).toBeLessThanOrEqual(245);
    expect(findQuietCut(new Array(400).fill(300), 150, 100, 300, 47)).toBe(150);
    expect(findQuietCut(new Array(400).fill(300), 50, 100, 300, 47)).toBe(100);
  });
});

describe('splitPlanItem and segmentByteLength', () => {
  it('halves a segment near a quiet spot, tiles the frame range and keeps the first lead', async () => {
    // loud everywhere, quiet around 480 s
    const info = await recording(900, (t) => (t >= 477 && t < 483 ? 5 : 300));
    const [seg0, seg1] = planSegments(info, { maxSegmentSeconds: 450, maxSegmentBytes: 1e12, overlapSeconds: 8 }).items;
    expect(seg1.leadOverlapSec).toBeGreaterThan(0);
    const mid = (seg1.startSec + seg1.endSec) / 2;
    const subs = splitPlanItem(info, seg1, [mid], 8, 50);
    expect(subs).toHaveLength(2);
    expect(subs[0]).toMatchObject({ startSec: seg1.startSec, leadOverlapSec: seg1.leadOverlapSec, firstFrame: seg1.firstFrame, splitDepth: 1 });
    expect(subs[1].lastFrame).toBe(seg1.lastFrame);
    expect(subs[1].endSec).toBe(seg1.endSec);
    expect(subs[0].lastFrame).toBe(Math.round(subs[1].startSec / FD));
    expect(subs[1].startSec).toBeCloseTo(mid, -2);
    expect(subs[1].leadOverlapSec).toBeCloseTo(8, 0);
    expect(subs[1].firstFrame).toBe(subs[0].lastFrame - Math.ceil(8 / FD));
    expect(seg0.lastFrame).toBeLessThan(seg1.lastFrame);
    // a second level carries the depth
    const deeper = splitPlanItem(info, subs[0], [(subs[0].startSec + subs[0].endSec) / 2], 8, 20);
    expect(deeper.every((d) => d.splitDepth === 2)).toBe(true);
  });

  it('snaps the cut into a quiet region', async () => {
    const info = await recording(600, (t) => (t >= 300 && t < 306 ? 5 : 300));
    const item = planSegments(info, { maxSegmentSeconds: 900, maxSegmentBytes: 1e12, overlapSeconds: 8 }).items[0];
    const [, b] = splitPlanItem(info, item, [290], 8, 30);
    expect(b.startSec).toBeGreaterThan(299);
    expect(b.startSec).toBeLessThan(307);
  });

  it('supports several cuts, keeps them inside the item and returns the item when none is possible', async () => {
    const info = await recording(300, () => 300);
    const item = planSegments(info, { maxSegmentSeconds: 900, maxSegmentBytes: 1e12, overlapSeconds: 8 }).items[0];
    const subs = splitPlanItem(info, item, [100, 200], 8, 10);
    expect(subs).toHaveLength(3);
    expect(subs.map((s) => s.startSec)).toEqual([...subs.map((s) => s.startSec)].sort((a, b) => a - b));
    expect(subs[0].firstFrame).toBe(0);
    expect(subs[2].lastFrame).toBe(item.lastFrame);
    // a target at the very edge is pushed in by the margin; a duplicate target is dropped
    const edge = splitPlanItem(info, item, [1, 1.5], 8, 10);
    expect(edge).toHaveLength(3); // the second target is pushed 30 s past the first cut
    expect(edge[1].startSec).toBeGreaterThanOrEqual(30 - 2 * FD);
    expect(edge[2].startSec).toBeGreaterThanOrEqual(edge[1].startSec + 30 - 2 * FD);
    expect(splitPlanItem(info, item, [100, 100], 8, 10)).toHaveLength(3);
    const one = { ...item, endSec: FD, firstFrame: 0, lastFrame: 1, leadOverlapSec: 0 };
    expect(splitPlanItem(info, one, [FD / 2], 8, 1)).toEqual([one]);
  });

  it('measures the upload size of an item including ADTS headers', async () => {
    const info = await recording(60, () => 300);
    const item = planSegments(info, { maxSegmentSeconds: 900, maxSegmentBytes: 1e12, overlapSeconds: 8 }).items[0];
    const frames = item.lastFrame - item.firstFrame;
    expect(segmentByteLength(info, item)).toBeGreaterThanOrEqual(frames * 307);
    expect(segmentByteLength(info, item)).toBeLessThanOrEqual(frames * 318);
  });
});

describe('quietShare and isFlatRecording', () => {
  it('reports a quiet tail and a loud middle', async () => {
    const info = await recording(300, (t) => (t >= 250 ? 5 : 300));
    expect(quietShare(info, 255, 300)).toBeGreaterThanOrEqual(0.9);
    expect(quietShare(info, 20, 200)).toBe(0);
    expect(quietShare(info, 10, 10)).toBe(0);
    expect(isFlatRecording(info)).toBe(false);
  });

  it('flat recordings are flat and have no quiet share', async () => {
    const m = buildMp4({ frameSizes: new Array<number>(Math.round((120 * 48000) / 1024)).fill(300), constantStsz: true });
    const info = await inspectAudio(src(m.blob, 777));
    expect(isFlatRecording(info)).toBe(true);
    expect(quietShare(info, 0, 120)).toBe(0);
  });
});
