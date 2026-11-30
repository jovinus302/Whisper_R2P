import { execFileSync } from 'node:child_process';
import { mkdtempSync, openSync, closeSync, readSync, readFileSync, fstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ffmpegPath from 'ffmpeg-static';
import type { AudioSource, BlobLike } from '../../src/types';

export const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');

/** Planted digital silences (seconds) in tone-silence*.m4a. Keep in sync with scripts/make-fixtures.mjs. */
export const TONE_SILENCES: Array<[number, number]> = [
  [11, 13.5],
  [16.5, 19],
];

// ---------------------------------------------------------------- BlobLike adapters

/** BlobLike over an in-memory Buffer. */
export class BufferBlob implements BlobLike {
  constructor(
    private readonly buf: Uint8Array,
    private readonly start = 0,
    private readonly end = buf.length,
  ) {}
  get size(): number {
    return this.end - this.start;
  }
  slice(start = 0, end = this.size): BlobLike {
    const s = this.start + Math.max(0, Math.min(start, this.size));
    const e = this.start + Math.max(0, Math.min(end, this.size));
    return new BufferBlob(this.buf, s, Math.max(s, e));
  }
  async arrayBuffer(): Promise<ArrayBuffer> {
    const out = new Uint8Array(this.size);
    out.set(this.buf.subarray(this.start, this.end));
    return out.buffer;
  }
}

/** BlobLike over a file on disk (reads on demand with positional reads). */
export class FileBlob implements BlobLike {
  readonly size: number;
  constructor(
    private readonly path: string,
    private readonly start = 0,
    end?: number,
    total?: number,
  ) {
    const fileSize = total ?? sizeOf(path);
    this.size = (end ?? fileSize) - start;
    this.total = fileSize;
  }
  private readonly total: number;
  slice(start = 0, end = this.size): BlobLike {
    const s = this.start + Math.max(0, Math.min(start, this.size));
    const e = this.start + Math.max(0, Math.min(end, this.size));
    return new FileBlob(this.path, s, Math.max(s, e), this.total);
  }
  async arrayBuffer(): Promise<ArrayBuffer> {
    const out = new Uint8Array(this.size);
    const fd = openSync(this.path, 'r');
    try {
      let got = 0;
      while (got < this.size) {
        const n = readSync(fd, out, got, this.size - got, this.start + got);
        if (n <= 0) break;
        got += n;
      }
    } finally {
      closeSync(fd);
    }
    return out.buffer;
  }
}

function sizeOf(path: string): number {
  const fd = openSync(path, 'r');
  try {
    return fstatSync(fd).size;
  } finally {
    closeSync(fd);
  }
}

export function fileSource(path: string, name = 'test.m4a', lastModified = 1_700_000_000_000): AudioSource {
  return { blob: new FileBlob(path), name, lastModified };
}

export function fixtureSource(file: string): AudioSource {
  return fileSource(join(FIXTURES, file), file);
}

export function readFixture(file: string): Uint8Array {
  return new Uint8Array(readFileSync(join(FIXTURES, file)));
}

/** Wraps a BlobLike and counts bytes / calls requested via arrayBuffer(). */
export class CountingBlob implements BlobLike {
  constructor(
    private readonly inner: BlobLike,
    readonly stats: { bytes: number; reads: number } = { bytes: 0, reads: 0 },
  ) {}
  get size(): number {
    return this.inner.size;
  }
  slice(start?: number, end?: number): BlobLike {
    return new CountingBlob(this.inner.slice(start, end), this.stats);
  }
  async arrayBuffer(): Promise<ArrayBuffer> {
    const ab = await this.inner.arrayBuffer();
    this.stats.bytes += ab.byteLength;
    this.stats.reads += 1;
    return ab;
  }
}

// ---------------------------------------------------------------- virtual (sparse) blob

interface Part {
  len: number;
  data?: Uint8Array;
  /** Byte generator by absolute file offset (for huge, fake media data). */
  gen?: (absOffset: number) => number;
}

/** A large file built from real header bytes and generated filler; never allocates the filler. */
export class VirtualBlob implements BlobLike {
  constructor(
    private readonly parts: Part[],
    private readonly start = 0,
    private readonly end = parts.reduce((a, p) => a + p.len, 0),
  ) {}
  get size(): number {
    return this.end - this.start;
  }
  slice(start = 0, end = this.size): BlobLike {
    const s = this.start + Math.max(0, Math.min(start, this.size));
    const e = this.start + Math.max(0, Math.min(end, this.size));
    return new VirtualBlob(this.parts, s, Math.max(s, e));
  }
  async arrayBuffer(): Promise<ArrayBuffer> {
    const out = new Uint8Array(this.size);
    let pos = 0;
    for (const p of this.parts) {
      const pEnd = pos + p.len;
      const a = Math.max(pos, this.start);
      const b = Math.min(pEnd, this.end);
      for (let abs = a; abs < b; abs++) {
        out[abs - this.start] = p.data ? p.data[abs - pos] : p.gen!(abs);
      }
      pos = pEnd;
    }
    return out.buffer;
  }
}

/** Deterministic fake media byte as a function of absolute file offset. */
export const fakeByte = (abs: number): number => (abs * 7 + 13) & 0xff;

// ---------------------------------------------------------------- minimal MP4 builder

const u32 = (v: number) => Uint8Array.of((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255);
const u16 = (v: number) => Uint8Array.of((v >>> 8) & 255, v & 255);
const u64 = (v: number) => {
  const hi = Math.floor(v / 4294967296);
  return concat(u32(hi), u32(v >>> 0));
};
function table(values: number[], width: 4 | 8): Uint8Array {
  const out = new Uint8Array(values.length * width);
  const dv = new DataView(out.buffer);
  values.forEach((v, i) => {
    if (width === 4) dv.setUint32(i * 4, v);
    else {
      dv.setUint32(i * 8, Math.floor(v / 4294967296));
      dv.setUint32(i * 8 + 4, v >>> 0);
    }
  });
  return out;
}
const str = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
function concat(...arrs: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(arrs.reduce((a, b) => a + b.length, 0));
  let p = 0;
  for (const a of arrs) {
    out.set(a, p);
    p += a.length;
  }
  return out;
}
const box = (type: string, ...payload: Uint8Array[]) => {
  const body = concat(...payload);
  return concat(u32(8 + body.length), str(type), body);
};
const fullBox = (type: string, ...payload: Uint8Array[]) => box(type, u32(0), ...payload);

export const FREQS = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

export interface Mp4Options {
  frameSizes: number[];
  sampleRate?: number;
  channels?: number;
  /** Audio object type in the AudioSpecificConfig (2 = LC; 5 = explicit SBR). */
  objectType?: number;
  /** Raw AudioSpecificConfig override. */
  asc?: Uint8Array;
  moovAtEnd?: boolean;
  co64?: boolean;
  /** Use a constant sample size in stsz (frameSizes must all be equal). */
  constantStsz?: boolean;
  /** Emit mdat with a 64-bit (size==1) header. */
  bigMdatHeader?: boolean;
  /** Frames per chunk (default 21). */
  framesPerChunk?: number;
  /** Filler bytes between chunks (breaks contiguity). */
  chunkGap?: number;
  /** Sample entry fourcc (default mp4a). */
  entryType?: string;
  /** Add a second audio track. */
  twoTracks?: boolean;
  /** Extra bytes appended at the end of the file (e.g. to push moov... or pad). */
}

export interface BuiltMp4 {
  blob: VirtualBlob;
  frameOffsets: number[];
  frameSizes: number[];
  fileSize: number;
  sampleRate: number;
}

function buildAsc(objectType: number, sampleRate: number, channels: number): Uint8Array {
  const sfi = FREQS.indexOf(sampleRate);
  const v = (objectType << 11) | (sfi << 7) | (channels << 3);
  return u16(v);
}

/** Build a minimal valid M4A whose media data is fake (generated) so huge files stay cheap. */
export function buildMp4(o: Mp4Options): BuiltMp4 {
  const sampleRate = o.sampleRate ?? 48000;
  const channels = o.channels ?? 1;
  const objectType = o.objectType ?? 2;
  const fps = o.framesPerChunk ?? 21;
  const gap = o.chunkGap ?? 0;
  const n = o.frameSizes.length;
  const asc = o.asc ?? buildAsc(objectType, sampleRate, channels);

  const ftyp = box('ftyp', str('M4A '), u32(0), str('M4A '), str('mp42'), str('isom'));
  const chunkCount = Math.ceil(n / fps);

  const buildMoov = (chunkOffsets: number[]): Uint8Array => {
    const esds = fullBox(
      'esds',
      Uint8Array.of(0x03, 23 + asc.length, 0, 1, 0),
      // DecoderConfigDescriptor: tag, len, objectType 0x40, streamType, bufferSize(3), maxBitrate(4), avgBitrate(4)
      Uint8Array.of(0x04, 15 + asc.length, 0x40, 0x15, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0),
      Uint8Array.of(0x05, asc.length),
      asc,
      Uint8Array.of(0x06, 0x01, 0x02),
    );
    const entry = box(
      o.entryType ?? 'mp4a',
      new Uint8Array(6),
      u16(1),
      new Uint8Array(8),
      u16(channels),
      u16(16),
      u32(0),
      u32(sampleRate * 65536),
      esds,
    );
    const stsd = fullBox('stsd', u32(1), entry);
    const stts = fullBox('stts', u32(1), u32(n), u32(1024));
    const runs: Uint8Array[] = [];
    const fullChunks = Math.floor(n / fps);
    const rem = n - fullChunks * fps;
    if (fullChunks > 0) runs.push(concat(u32(1), u32(fps), u32(1)));
    if (rem > 0) runs.push(concat(u32(fullChunks + 1), u32(rem), u32(1)));
    const stsc = fullBox('stsc', u32(runs.length), ...runs);
    const stsz = o.constantStsz
      ? fullBox('stsz', u32(o.frameSizes[0]), u32(n))
      : fullBox('stsz', u32(0), u32(n), table(o.frameSizes, 4));
    const stco = o.co64
      ? fullBox('co64', u32(chunkCount), table(chunkOffsets, 8))
      : fullBox('stco', u32(chunkCount), table(chunkOffsets, 4));
    const stbl = box('stbl', stsd, stts, stsc, stsz, stco);
    const minf = box('minf', fullBox('smhd', u32(0)), stbl);
    const hdlr = fullBox('hdlr', u32(0), str('soun'), new Uint8Array(12), Uint8Array.of(0));
    const mdhd = fullBox('mdhd', u32(0), u32(0), u32(sampleRate), u32(n * 1024), u16(0x55c4), u16(0));
    const trak = box('trak', fullBox('tkhd', new Uint8Array(80)), box('mdia', mdhd, hdlr, minf));
    const mvhd = fullBox('mvhd', new Uint8Array(96));
    return box('moov', mvhd, trak, ...(o.twoTracks ? [trak] : []));
  };

  const mdatHeaderLen = o.bigMdatHeader ? 16 : 8;
  // Chunk payload layout inside mdat.
  const chunkRel: number[] = [];
  const frameRel: number[] = [];
  let rel = 0;
  for (let c = 0; c < chunkCount; c++) {
    chunkRel.push(rel);
    for (let k = c * fps; k < Math.min(n, (c + 1) * fps); k++) {
      frameRel.push(rel);
      rel += o.frameSizes[k];
    }
    rel += gap;
  }
  const mdatPayload = rel;
  const moovSize = buildMoov(chunkRel.map(() => 0)).length;
  const mdatStart = o.moovAtEnd ? ftyp.length : ftyp.length + moovSize;
  const dataStart = mdatStart + mdatHeaderLen;
  const moov = buildMoov(chunkRel.map((r) => dataStart + r));
  const mdatHeader = o.bigMdatHeader
    ? concat(u32(1), str('mdat'), u64(mdatHeaderLen + mdatPayload))
    : concat(u32(mdatHeaderLen + mdatPayload), str('mdat'));

  const parts: Part[] = [{ len: ftyp.length, data: ftyp }];
  if (!o.moovAtEnd) parts.push({ len: moov.length, data: moov });
  parts.push({ len: mdatHeader.length, data: mdatHeader });
  parts.push({ len: mdatPayload, gen: fakeByte });
  if (o.moovAtEnd) parts.push({ len: moov.length, data: moov });
  const blob = new VirtualBlob(parts);
  return {
    blob,
    frameOffsets: frameRel.map((r) => dataStart + r),
    frameSizes: o.frameSizes,
    fileSize: blob.size,
    sampleRate,
  };
}

// ---------------------------------------------------------------- ffmpeg-generated temp file

/** Generate a very-low-bitrate m4a of the given length into a temp dir (not stored in the repo). */
export function generateLongM4a(seconds: number): string {
  const dir = mkdtempSync(join(tmpdir(), 'r2p-audio-'));
  const out = join(dir, 'long.m4a');
  // 60 s period: 5 s quiet gap, rest noise-like signal; 8 kHz mono at 8 kb/s.
  const expr =
    "(1-between(mod(t,60),30,35))*0.3*(sin(2*PI*441*t)+sin(2*PI*1873*t+sin(t*37))+sin(2*PI*3119*t))";
  execFileSync(
    ffmpegPath as string,
    ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `aevalsrc='${expr}':s=8000:d=${seconds}`,
      '-ac', '1', '-c:a', 'aac', '-b:a', '8k', out],
    { stdio: 'inherit' },
  );
  return out;
}

/** Parse ADTS frames from a segment; returns header info per frame. */
export function parseAdts(bytes: Uint8Array): Array<{ profile: number; sfi: number; ch: number; len: number; payloadStart: number }> {
  const frames = [];
  let p = 0;
  while (p < bytes.length) {
    if (bytes[p] !== 0xff || (bytes[p + 1] & 0xf6) !== 0xf0) throw new Error(`no ADTS sync at ${p}`);
    const profile = bytes[p + 2] >> 6;
    const sfi = (bytes[p + 2] >> 2) & 15;
    const ch = ((bytes[p + 2] & 1) << 2) | (bytes[p + 3] >> 6);
    const len = ((bytes[p + 3] & 3) << 11) | (bytes[p + 4] << 3) | (bytes[p + 5] >> 5);
    frames.push({ profile, sfi, ch, len, payloadStart: p + 7 });
    p += len;
  }
  if (p !== bytes.length) throw new Error('ADTS length overrun');
  return frames;
}
