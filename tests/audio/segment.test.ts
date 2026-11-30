import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ffmpegPath from 'ffmpeg-static';
import { describe, expect, it } from 'vitest';
import { clipItem, inspectAudio, planSegments, readSegment, releaseAudio } from '../../src/audio';
import type { AudioInfo, AudioSource } from '../../src/types';
import {
  CountingBlob,
  FREQS,
  buildMp4,
  fakeByte,
  fileSource,
  fixtureSource,
  generateLongM4a,
  parseAdts,
} from './helpers';

const src = (blob: AudioSource['blob'], lastModified = 1): AudioSource => ({ blob, name: 'x.m4a', lastModified });

describe('readSegment', () => {
  it('writes valid ADTS frames whose payloads match the source, and preserves every frame', async () => {
    const n = 3000;
    const sizes = Array.from({ length: n }, (_, i) => 200 + ((i * 53) % 400));
    const m = buildMp4({ frameSizes: sizes, sampleRate: 44100, channels: 2, chunkGap: 3, moovAtEnd: true });
    const source = src(m.blob);
    const info = await inspectAudio(source);
    const plan = planSegments(info, { maxSegmentSeconds: 20, maxSegmentBytes: 15_000_000, overlapSeconds: 3 });
    expect(plan.items.length).toBeGreaterThan(3);

    let frames = 0;
    const seenStarts: number[] = [];
    for (const item of plan.items) {
      const seg = await readSegment(source, info, item);
      expect(seg.mime).toBe('audio/aac');
      expect(seg.fileName).toBe(`segment-${String(item.index + 1).padStart(3, '0')}.aac`);
      expect(seg.plan).toBe(item);
      const adts = parseAdts(seg.bytes);
      expect(adts).toHaveLength(item.lastFrame - item.firstFrame);
      adts.forEach((h, k) => {
        const f = item.firstFrame + k;
        expect(h.profile).toBe(1); // AAC-LC => profile 2 - 1
        expect(h.sfi).toBe(FREQS.indexOf(44100));
        expect(h.ch).toBe(2);
        expect(h.len).toBe(sizes[f] + 7);
        // spot-check payload bytes (first/last byte of each frame) against the source generator
        expect(seg.bytes[h.payloadStart]).toBe(fakeByte(m.frameOffsets[f]));
        expect(seg.bytes[h.payloadStart + sizes[f] - 1]).toBe(fakeByte(m.frameOffsets[f] + sizes[f] - 1));
      });
      const lead = Math.round((item.leadOverlapSec * 44100) / 1024);
      frames += adts.length - lead;
      seenStarts.push(item.firstFrame + lead);
    }
    expect(frames).toBe(n);
    expect(seenStarts[0]).toBe(0);
  });

  it('reads no more than about the segment bytes, coalescing contiguous frames', async () => {
    const n = 6000;
    const m = buildMp4({ frameSizes: new Array<number>(n).fill(341), moovAtEnd: true });
    const counting = new CountingBlob(m.blob);
    const source = src(counting);
    const info = await inspectAudio(source);
    const plan = planSegments(info, { maxSegmentSeconds: 60, maxSegmentBytes: 15_000_000, overlapSeconds: 3 });
    const item = plan.items[1];
    counting.stats.bytes = 0;
    counting.stats.reads = 0;
    const seg = await readSegment(source, info, item);
    const payload = (item.lastFrame - item.firstFrame) * 341;
    expect(counting.stats.bytes).toBe(payload);
    expect(counting.stats.reads).toBe(1);
    expect(seg.bytes.length).toBe(payload + 7 * (item.lastFrame - item.firstFrame));
  });

  it('splits very large contiguous ranges into bounded reads', async () => {
    const n = 40_000; // ~13.6 MB of payload
    const m = buildMp4({ frameSizes: new Array<number>(n).fill(341) });
    const counting = new CountingBlob(m.blob);
    const source = src(counting);
    const info = await inspectAudio(source);
    counting.stats.bytes = 0;
    counting.stats.reads = 0;
    const seg = await readSegment(source, info, {
      index: 0, startSec: 0, endSec: info.durationSec, leadOverlapSec: 0, firstFrame: 0, lastFrame: n,
    });
    expect(counting.stats.bytes).toBe(n * 341);
    expect(counting.stats.reads).toBeGreaterThan(1);
    expect(counting.stats.reads).toBeLessThan(10);
    expect(seg.bytes.length).toBe(n * 348);
  });

  it('handles non-contiguous chunks with one read per run and no extra bytes', async () => {
    const m = buildMp4({ frameSizes: new Array<number>(210).fill(100), framesPerChunk: 21, chunkGap: 9 });
    const counting = new CountingBlob(m.blob);
    const source = src(counting);
    const info = await inspectAudio(source);
    counting.stats.bytes = 0;
    counting.stats.reads = 0;
    await readSegment(source, info, {
      index: 0, startSec: 0, endSec: 1, leadOverlapSec: 0, firstFrame: 0, lastFrame: 210,
    });
    expect(counting.stats.bytes).toBe(21_000);
    expect(counting.stats.reads).toBe(10);
  });

  it('tells the caller to call inspectAudio again when the table is not cached', async () => {
    const source = fixtureSource('tone-silence.m4a');
    const info = await inspectAudio(source);
    const plan = planSegments(info, { maxSegmentSeconds: 900, maxSegmentBytes: 15_000_000, overlapSeconds: 3 });
    releaseAudio(info);
    await expect(readSegment(source, info, plan.items[0])).rejects.toThrow('inspectAudio를 다시 호출');
    const fake: AudioInfo = { ...info, fingerprint: 'nope' };
    await expect(readSegment(source, fake, plan.items[0])).rejects.toThrow('inspectAudio를 다시 호출');
  });

  it('segments of the ffmpeg fixture decode cleanly with ffmpeg', async () => {
    const source = fixtureSource('tone-silence.m4a');
    const info = await inspectAudio(source);
    const plan = planSegments(info, { maxSegmentSeconds: 10, maxSegmentBytes: 15_000_000, overlapSeconds: 1 });
    const dir = mkdtempSync(join(tmpdir(), 'r2p-seg-'));
    try {
      let total = 0;
      for (const item of plan.items) {
        const seg = await readSegment(source, info, item);
        const path = join(dir, seg.fileName);
        writeFileSync(path, seg.bytes);
        const out = execFileSync(ffmpegPath as string, ['-v', 'error', '-i', path, '-f', 'null', '-'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        expect(out).toBe('');
        total += item.endSec - item.startSec;
      }
      expect(total).toBeCloseTo(info.durationSec, 6);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('splits a real >2 h low-bitrate m4a (generated at test time) and keeps all frames', async () => {
    const path = generateLongM4a(7300);
    try {
      const source = fileSource(path);
      const info = await inspectAudio(source);
      expect(info.durationSec).toBeGreaterThan(7200);
      expect(info.sampleRate).toBe(8000);
      const plan = planSegments(info, { maxSegmentSeconds: 900, maxSegmentBytes: 15_000_000, overlapSeconds: 3 });
      expect(plan.items.length).toBeGreaterThanOrEqual(9);
      let frames = 0;
      for (const item of plan.items) {
        const seg = await readSegment(source, info, item);
        const adts = parseAdts(seg.bytes);
        const lead = Math.round((item.leadOverlapSec * 8000) / 1024);
        frames += adts.length - lead;
        expect(seg.bytes.length).toBeLessThan(15_000_000);
      }
      expect(frames).toBe(info.frameCount);
    } finally {
      rmSync(join(path, '..'), { recursive: true, force: true });
    }
  }, 180_000);
});

describe('clipItem', () => {
  it('maps seconds to frames, clamps to the recording and reads back as a valid clip', async () => {
    const n = 2000;
    const sizes = Array.from({ length: n }, () => 300);
    const m = buildMp4({ frameSizes: sizes, sampleRate: 44100, channels: 1, chunkGap: 3, moovAtEnd: false });
    const source = src(m.blob);
    const info = await inspectAudio(source);
    const fd = 1024 / info.sampleRate;
    const c = clipItem(info, 10, 18);
    expect(c.index).toBe(-1);
    expect(c.leadOverlapSec).toBe(0);
    expect(c.firstFrame).toBe(Math.round(10 / fd));
    expect(c.lastFrame).toBe(Math.round(18 / fd));
    const seg = await readSegment(source, info, c);
    expect(seg.bytes.length).toBe((c.lastFrame - c.firstFrame) * (300 + 7));
    const past = clipItem(info, info.durationSec - 1, info.durationSec + 50);
    expect(past.lastFrame).toBe(n);
    expect(past.firstFrame).toBeLessThan(n);
    const neg = clipItem(info, -5, 0);
    expect(neg.firstFrame).toBe(0);
    expect(neg.lastFrame).toBe(1);
    releaseAudio(info);
  });
});
