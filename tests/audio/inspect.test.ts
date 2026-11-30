import { describe, expect, it } from 'vitest';
import { inspectAudio } from '../../src/audio';
import type { AudioSource } from '../../src/types';
import { BufferBlob, CountingBlob, FREQS, buildMp4, fixtureSource, readFixture } from './helpers';

const SUPPORTED = '지원하지 않는 파일 형식입니다. m4a(AAC) 녹음 파일만 지원합니다.';

const src = (blob: AudioSource['blob'], lastModified = 1_700_000_000_000): AudioSource => ({
  blob,
  name: 'x.m4a',
  lastModified,
});
const flat = (n: number, size = 340) => new Array<number>(n).fill(size);

function asBits(bits: string): Uint8Array {
  const padded = bits.padEnd(Math.ceil(bits.length / 8) * 8, '0');
  const out = new Uint8Array(padded.length / 8);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(padded.slice(i * 8, i * 8 + 8), 2);
  return out;
}

describe('inspectAudio', () => {
  it('parses the ffmpeg fixture (moov at end)', async () => {
    const info = await inspectAudio(fixtureSource('tone-silence.m4a'));
    expect(info.container).toBe('m4a');
    expect(info.codec).toBe('aac');
    expect(info.sampleRate).toBe(48000);
    expect(info.channels).toBe(1);
    expect(info.durationSec).toBeGreaterThan(29.9);
    expect(info.durationSec).toBeLessThan(31);
    expect(info.frameCount).toBe(Math.round((info.durationSec * 48000) / 1024));
    expect(info.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    const size = readFixture('tone-silence.m4a').length;
    expect(info.bytesPerSecond).toBeCloseTo(size / info.durationSec, 6);
  });

  it('parses the faststart fixture (moov at start) identically', async () => {
    const a = await inspectAudio(fixtureSource('tone-silence.m4a'));
    const b = await inspectAudio(fixtureSource('tone-silence-faststart.m4a'));
    expect(b.frameCount).toBe(a.frameCount);
    expect(b.durationSec).toBe(a.durationSec);
  });

  it('fingerprint depends on lastModified and content', async () => {
    const f = fixtureSource('tone-silence.m4a');
    const a = await inspectAudio(f);
    const b = await inspectAudio({ ...f, lastModified: f.lastModified + 1 });
    const c = await inspectAudio(f);
    expect(a.fingerprint).not.toBe(b.fingerprint);
    expect(a.fingerprint).toBe(c.fingerprint);
  });

  it.each([
    ['moov at start', { moovAtEnd: false }],
    ['moov at end', { moovAtEnd: true }],
    ['co64', { co64: true, moovAtEnd: true }],
    ['constant stsz', { constantStsz: true }],
    ['64-bit mdat header', { bigMdatHeader: true }],
    ['non-contiguous chunks', { chunkGap: 5 }],
  ])('parses synthetic MP4: %s', async (_name, opts) => {
    const n = 1000;
    const m = buildMp4({ frameSizes: flat(n), ...opts });
    const info = await inspectAudio(src(m.blob));
    expect(info.frameCount).toBe(n);
    expect(info.sampleRate).toBe(48000);
    expect(info.durationSec).toBeCloseTo((n * 1024) / 48000, 9);
    expect(info.bytesPerSecond).toBeCloseTo(m.fileSize / info.durationSec, 6);
  });

  it('reads sample rate / channel config from the AudioSpecificConfig', async () => {
    const m = buildMp4({ frameSizes: flat(100), sampleRate: 44100, channels: 2 });
    const info = await inspectAudio(src(m.blob));
    expect(info.sampleRate).toBe(44100);
    expect(info.channels).toBe(2);
    expect(FREQS.indexOf(44100)).toBe(4);
  });

  it('reads only a small fraction of a large (>2 h, ~115 MB) file', async () => {
    const n = Math.round((2.2 * 3600 * 48000) / 1024);
    const m = buildMp4({ frameSizes: flat(n, 341), moovAtEnd: true });
    const counting = new CountingBlob(m.blob);
    const info = await inspectAudio(src(counting));
    expect(info.frameCount).toBe(n);
    expect(m.fileSize).toBeGreaterThan(100_000_000);
    expect(counting.stats.bytes).toBeLessThan(m.fileSize * 0.05);
    expect(counting.stats.reads).toBeLessThan(20);
  });

  it('handles co64 offsets beyond 4 GiB', async () => {
    const m = buildMp4({ frameSizes: flat(100), framesPerChunk: 1, chunkGap: 50_000_000, co64: true, bigMdatHeader: true, moovAtEnd: true });
    expect(m.fileSize).toBeGreaterThan(2 ** 32);
    const info = await inspectAudio(src(m.blob));
    expect(info.frameCount).toBe(100);
  });
});

describe('inspectAudio rejections', () => {
  it('rejects WAV with the Korean message', async () => {
    const p = inspectAudio(fixtureSource('tiny.wav'));
    await expect(p).rejects.toThrow(SUPPORTED);
    await expect(inspectAudio(fixtureSource('tiny.wav'))).rejects.toThrow('WAV');
  });

  it('rejects MP3 with the Korean message', async () => {
    await expect(inspectAudio(fixtureSource('tiny.mp3'))).rejects.toThrow(SUPPORTED);
    await expect(inspectAudio(fixtureSource('tiny.mp3'))).rejects.toThrow('MP3');
  });

  it('rejects empty and garbage input', async () => {
    await expect(inspectAudio(src(new BufferBlob(new Uint8Array(0))))).rejects.toThrow(SUPPORTED);
    await expect(inspectAudio(src(new BufferBlob(new Uint8Array(500).fill(7))))).rejects.toThrow(SUPPORTED);
  });

  it('rejects explicit HE-AAC (SBR object type 5)', async () => {
    const m = buildMp4({ frameSizes: flat(50), objectType: 5 });
    await expect(inspectAudio(src(m.blob))).rejects.toThrow(/HE-AAC/);
    await expect(inspectAudio(src(m.blob))).rejects.toThrow(SUPPORTED);
  });

  it('rejects backward-compatible SBR signalling (sync extension 0x2b7)', async () => {
    // aot=2, sfi=3 (48k), ch=1, 3 flag bits, syncExtension 0x2b7, extAOT=5, sbrPresent=1
    const asc = asBits('00010' + '0011' + '0001' + '000' + '01010110111' + '00101' + '1');
    const m = buildMp4({ frameSizes: flat(50), asc });
    await expect(inspectAudio(src(m.blob))).rejects.toThrow(/HE-AAC/);
  });

  it('accepts a sync extension that says sbrPresentFlag=0 (as ffmpeg writes it)', async () => {
    const asc = asBits('00010' + '0011' + '0001' + '000' + '01010110111' + '00101' + '0');
    const m = buildMp4({ frameSizes: flat(50), asc });
    await expect(inspectAudio(src(m.blob))).resolves.toMatchObject({ sampleRate: 48000, channels: 1 });
  });

  it('rejects an explicit sampling frequency', async () => {
    const asc = asBits('00010' + '1111' + '0'.repeat(24) + '0001' + '000');
    const m = buildMp4({ frameSizes: flat(50), asc });
    await expect(inspectAudio(src(m.blob))).rejects.toThrow(SUPPORTED);
  });

  it('rejects non-LC object types and other codecs / track layouts', async () => {
    await expect(inspectAudio(src(buildMp4({ frameSizes: flat(50), objectType: 1 }).blob))).rejects.toThrow(/AAC-LC/);
    await expect(inspectAudio(src(buildMp4({ frameSizes: flat(50), entryType: 'alac' }).blob))).rejects.toThrow(/alac/);
    await expect(inspectAudio(src(buildMp4({ frameSizes: flat(50), twoTracks: true }).blob))).rejects.toThrow(/2개/);
  });

  it('rejects a truncated file (moov missing)', async () => {
    const m = buildMp4({ frameSizes: flat(200), moovAtEnd: true });
    const truncated = m.blob.slice(0, m.fileSize - 100);
    await expect(inspectAudio(src(truncated))).rejects.toThrow(SUPPORTED);
  });
});
