/**
 * Dependency-free MP4/M4A index parser. Reads only box headers and the `moov` box
 * (through BlobLike.slice), never the media data.
 */
import type { BlobLike } from '../types';

/** Thrown for unsupported / broken input. The message is user-facing Korean. */
export class AudioFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AudioFormatError';
  }
}

export const SUPPORTED_MESSAGE = '지원하지 않는 파일 형식입니다. m4a(AAC) 녹음 파일만 지원합니다.';

export function unsupported(detail: string): AudioFormatError {
  return new AudioFormatError(`${SUPPORTED_MESSAGE} (${detail})`);
}

/** Per-frame index of the single AAC track plus what is needed to write ADTS headers. */
export interface SampleTable {
  sizes: Uint32Array;
  /** Absolute file offsets (Float64 so files > 4 GiB work). */
  offsets: Float64Array;
  sampleRate: number;
  channels: number;
  /** MPEG-4 audio object type (2 = AAC-LC). */
  objectType: number;
  /** ADTS sampling frequency index. */
  freqIndex: number;
  fileSize: number;
  brand: string;
}

const MAX_MOOV_BYTES = 256 * 1024 * 1024;
const MAX_TOP_LEVEL_BOXES = 100_000;
const MAX_ADTS_PAYLOAD = 8191 - 7;
const FREQ_TABLE = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

async function readRange(blob: BlobLike, start: number, end: number): Promise<Uint8Array> {
  const e = Math.min(end, blob.size);
  if (e <= start) return new Uint8Array(0);
  return new Uint8Array(await blob.slice(start, e).arrayBuffer());
}

function fourcc(dv: DataView, p: number): string {
  return String.fromCharCode(dv.getUint8(p), dv.getUint8(p + 1), dv.getUint8(p + 2), dv.getUint8(p + 3));
}

function u64(dv: DataView, p: number): number {
  return dv.getUint32(p) * 4294967296 + dv.getUint32(p + 4);
}

/** Describe a non-MP4 file from its first bytes (for the error message). */
export function describeFormat(h: Uint8Array): string {
  const ascii = (a: number, n: number) => String.fromCharCode(...Array.from(h.subarray(a, a + n)));
  if (h.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WAVE') return '감지된 형식: WAV';
  if (h.length >= 3 && ascii(0, 3) === 'ID3') return '감지된 형식: MP3';
  if (h.length >= 2 && h[0] === 0xff && (h[1] & 0xe0) === 0xe0) {
    return (h[1] & 0x06) === 0 ? '감지된 형식: AAC(ADTS)' : '감지된 형식: MP3';
  }
  if (h.length >= 4 && ascii(0, 4) === 'OggS') return '감지된 형식: Ogg';
  if (h.length >= 4 && ascii(0, 4) === 'fLaC') return '감지된 형식: FLAC';
  if (h.length >= 4 && h[0] === 0x1a && h[1] === 0x45 && h[2] === 0xdf && h[3] === 0xa3) return '감지된 형식: WebM/Matroska';
  return '감지된 형식: 알 수 없음';
}

interface Box {
  type: string;
  /** payload start */
  start: number;
  end: number;
}

function listBoxes(dv: DataView, start: number, end: number): Box[] {
  const out: Box[] = [];
  let p = start;
  while (p + 8 <= end) {
    let size = dv.getUint32(p);
    const type = fourcc(dv, p + 4);
    let hdr = 8;
    if (size === 1) {
      if (p + 16 > end) break;
      size = u64(dv, p + 8);
      hdr = 16;
    } else if (size === 0) {
      size = end - p;
    }
    if (size < hdr || p + size > end) break;
    out.push({ type, start: p + hdr, end: p + size });
    p += size;
  }
  return out;
}

function child(dv: DataView, parent: Box, type: string): Box | undefined {
  return listBoxes(dv, parent.start, parent.end).find((b) => b.type === type);
}

class BitReader {
  private pos = 0;
  constructor(private readonly u8: Uint8Array) {}
  get remaining(): number {
    return this.u8.length * 8 - this.pos;
  }
  read(n: number): number {
    let v = 0;
    for (let i = 0; i < n; i++) {
      const byte = this.u8[this.pos >> 3] ?? 0;
      v = v * 2 + ((byte >> (7 - (this.pos & 7))) & 1);
      this.pos++;
    }
    return v;
  }
}

interface Asc {
  objectType: number;
  freqIndex: number;
  sampleRate: number;
  channels: number;
}

function parseAsc(asc: Uint8Array): Asc {
  const br = new BitReader(asc);
  if (asc.length < 2) throw unsupported('AudioSpecificConfig가 너무 짧음');
  let aot = br.read(5);
  if (aot === 31) aot = 32 + br.read(6);
  if (aot === 5 || aot === 29) throw unsupported('HE-AAC(SBR/PS) 오디오는 지원하지 않음');
  if (aot !== 2) throw unsupported(`AAC-LC가 아닌 오디오 객체 타입 ${aot}`);
  const freqIndex = br.read(4);
  if (freqIndex === 15) throw unsupported('명시적 샘플레이트(AudioSpecificConfig)는 지원하지 않음');
  const sampleRate = FREQ_TABLE[freqIndex];
  if (sampleRate === undefined) throw unsupported(`알 수 없는 샘플레이트 인덱스 ${freqIndex}`);
  const channels = br.read(4);
  if (channels < 1 || channels > 7) throw unsupported(`지원하지 않는 채널 구성 ${channels}`);
  const frameLengthFlag = br.read(1);
  br.read(1); // dependsOnCoreCoder
  br.read(1); // extensionFlag
  if (frameLengthFlag === 1) throw unsupported('960 샘플 프레임 AAC는 지원하지 않음');
  // Backward-compatible explicit signalling of SBR / PS (sync extension 0x2b7).
  // Some encoders (e.g. ffmpeg) write the extension with sbrPresentFlag=0, which is plain AAC-LC.
  if (br.remaining >= 11 + 5 && br.read(11) === 0x2b7) {
    const extAot = br.read(5);
    if (extAot === 5) {
      if (br.read(1) === 1) throw unsupported('HE-AAC(SBR/PS) 오디오는 지원하지 않음');
    } else if (extAot === 22 || extAot === 29) {
      throw unsupported('HE-AAC(SBR/PS) 오디오는 지원하지 않음');
    }
  }
  return { objectType: aot, freqIndex, sampleRate, channels };
}

function readDescLen(u8: Uint8Array, p: number): [number, number] {
  let len = 0;
  for (let i = 0; i < 4; i++) {
    const b = u8[p++];
    if (b === undefined) throw unsupported('esds 구조 오류');
    len = (len << 7) | (b & 0x7f);
    if (!(b & 0x80)) break;
  }
  return [len, p];
}

/** Returns the AudioSpecificConfig bytes from an esds box payload. */
function parseEsds(u8: Uint8Array, start: number, end: number): Uint8Array {
  let p = start + 4; // version/flags
  if (u8[p] !== 0x03) throw unsupported('esds 구조 오류');
  let len: number;
  [len, p] = readDescLen(u8, p + 1);
  p += 2; // ES_ID
  const flags = u8[p++];
  if (flags & 0x80) p += 2;
  if (flags & 0x40) p += 1 + u8[p];
  if (flags & 0x20) p += 2;
  while (p < end) {
    const tag = u8[p];
    [len, p] = readDescLen(u8, p + 1);
    if (tag === 0x04) {
      const oti = u8[p];
      if (oti !== 0x40 && oti !== 0x66 && oti !== 0x67 && oti !== 0x68) {
        throw unsupported(`AAC가 아닌 오디오 코덱(objectTypeIndication 0x${(oti ?? 0).toString(16)})`);
      }
      let q = p + 13;
      if (u8[q] !== 0x05) throw unsupported('AudioSpecificConfig 없음');
      let alen: number;
      [alen, q] = readDescLen(u8, q + 1);
      return u8.subarray(q, q + alen);
    }
    p += len;
  }
  throw unsupported('esds에 DecoderConfig 없음');
}

/** Find the top-level `moov` box by walking headers only. */
async function locateMoov(blob: BlobLike): Promise<{ start: number; end: number; brand: string }> {
  const size = blob.size;
  const head = await readRange(blob, 0, 32);
  if (head.length < 12 || String.fromCharCode(...Array.from(head.subarray(4, 8))) !== 'ftyp') {
    throw unsupported(describeFormat(head));
  }
  const brand = String.fromCharCode(...Array.from(head.subarray(8, 12)));
  let pos = 0;
  for (let i = 0; i < MAX_TOP_LEVEL_BOXES && pos + 8 <= size; i++) {
    const h = await readRange(blob, pos, pos + 16);
    const dv = new DataView(h.buffer, h.byteOffset, h.byteLength);
    let boxSize = dv.getUint32(0);
    const type = fourcc(dv, 4);
    let hdr = 8;
    if (boxSize === 1) {
      if (h.length < 16) break;
      boxSize = u64(dv, 8);
      hdr = 16;
    } else if (boxSize === 0) {
      boxSize = size - pos;
    }
    if (boxSize < hdr) throw unsupported('손상된 MP4 박스 구조');
    if (type === 'moov') {
      if (pos + boxSize > size) throw unsupported('파일이 중간에 잘렸거나 손상됨(moov 불완전)');
      if (boxSize > MAX_MOOV_BYTES) throw unsupported('moov 박스가 너무 큼');
      return { start: pos + hdr, end: pos + boxSize, brand };
    }
    pos += boxSize;
  }
  throw unsupported('moov(인덱스) 박스를 찾을 수 없음. 녹음이 완전히 저장되지 않았을 수 있음');
}

/** Parse the sample table of the single AAC-LC audio track. Reads only the index. */
export async function parseMp4Index(blob: BlobLike): Promise<SampleTable> {
  const loc = await locateMoov(blob);
  const buf = await readRange(blob, loc.start, loc.end);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const moov: Box = { type: 'moov', start: 0, end: buf.length };

  const audioTracks: Box[] = [];
  const otherHandlers: string[] = [];
  for (const trak of listBoxes(dv, moov.start, moov.end).filter((b) => b.type === 'trak')) {
    const mdia = child(dv, trak, 'mdia');
    const hdlr = mdia && child(dv, mdia, 'hdlr');
    if (!mdia || !hdlr || hdlr.end - hdlr.start < 12) continue;
    const handler = fourcc(dv, hdlr.start + 8);
    if (handler === 'soun') audioTracks.push(mdia);
    else otherHandlers.push(handler);
  }
  if (audioTracks.length === 0) {
    const extra = otherHandlers.length ? `, 트랙: ${otherHandlers.join('/')}` : '';
    throw unsupported(`오디오 트랙이 없음${extra}`);
  }
  if (audioTracks.length > 1) throw unsupported(`오디오 트랙이 ${audioTracks.length}개 있음 (1개만 지원)`);
  const mdia = audioTracks[0];

  const mdhd = child(dv, mdia, 'mdhd');
  let timescale = 0;
  if (mdhd) timescale = dv.getUint8(mdhd.start) === 1 ? dv.getUint32(mdhd.start + 20) : dv.getUint32(mdhd.start + 12);

  const minf = child(dv, mdia, 'minf');
  const stbl = minf && child(dv, minf, 'stbl');
  if (!stbl) throw unsupported('stbl(샘플 테이블) 없음');
  const boxes = listBoxes(dv, stbl.start, stbl.end);
  const get = (t: string) => boxes.find((b) => b.type === t);

  // --- stsd / mp4a / esds ---
  const stsd = get('stsd');
  if (!stsd) throw unsupported('stsd 없음');
  const entry = listBoxes(dv, stsd.start + 8, stsd.end)[0];
  if (!entry) throw unsupported('stsd 항목 없음');
  if (entry.type !== 'mp4a') throw unsupported(`AAC가 아닌 오디오 코덱: ${entry.type}`);
  const soundVersion = dv.getUint16(entry.start + 8);
  const extra = soundVersion === 1 ? 16 : soundVersion === 2 ? 36 : 0;
  let kids = listBoxes(dv, entry.start + 28 + extra, entry.end);
  const wave = kids.find((b) => b.type === 'wave');
  if (wave) kids = kids.concat(listBoxes(dv, wave.start, wave.end));
  const esds = kids.find((b) => b.type === 'esds');
  if (!esds) throw unsupported('esds(AAC 설정) 없음');
  const asc = parseAsc(parseEsds(buf, esds.start, esds.end));

  // --- stsz ---
  const stsz = get('stsz');
  if (!stsz) throw unsupported('stsz 없음');
  const constSize = dv.getUint32(stsz.start + 4);
  const count = dv.getUint32(stsz.start + 8);
  if (count === 0) throw unsupported('오디오 프레임이 없음(조각난 fMP4 형식일 수 있음)');
  const sizes = new Uint32Array(count);
  if (constSize !== 0) {
    sizes.fill(constSize);
  } else {
    if (stsz.start + 12 + count * 4 > stsz.end) throw unsupported('손상된 stsz 박스');
    for (let i = 0; i < count; i++) sizes[i] = dv.getUint32(stsz.start + 12 + i * 4);
  }
  for (let i = 0; i < count; i++) {
    if (sizes[i] > MAX_ADTS_PAYLOAD) throw unsupported(`AAC 프레임이 너무 큼(${sizes[i]} 바이트)`);
  }

  // --- stts: all frames must be 1024 samples ---
  const stts = get('stts');
  if (!stts) throw unsupported('stts 없음');
  const sttsCount = dv.getUint32(stts.start + 4);
  let bestSamples = -1;
  let bestDelta = 0;
  for (let i = 0; i < sttsCount; i++) {
    const c = dv.getUint32(stts.start + 8 + i * 8);
    if (c > bestSamples) {
      bestSamples = c;
      bestDelta = dv.getUint32(stts.start + 12 + i * 8);
    }
  }
  if (timescale > 0 && bestDelta * asc.sampleRate !== 1024 * timescale) {
    throw unsupported('AAC 프레임 길이가 1024 샘플이 아님');
  }

  // --- stsc / stco|co64 ---
  const stsc = get('stsc');
  const stco = get('stco');
  const co64 = get('co64');
  if (!stsc || (!stco && !co64)) throw unsupported('stsc/stco 없음');
  const runCount = dv.getUint32(stsc.start + 4);
  const runFirst: number[] = [];
  const runSpc: number[] = [];
  for (let i = 0; i < runCount; i++) {
    runFirst.push(dv.getUint32(stsc.start + 8 + i * 12));
    runSpc.push(dv.getUint32(stsc.start + 12 + i * 12));
  }
  const chunkBox = (stco ?? co64) as Box;
  const chunkCount = dv.getUint32(chunkBox.start + 4);
  const is64 = !stco;
  if (chunkBox.start + 8 + chunkCount * (is64 ? 8 : 4) > chunkBox.end) throw unsupported('손상된 청크 오프셋 박스');

  const offsets = new Float64Array(count);
  let sample = 0;
  let run = 0;
  for (let c = 0; c < chunkCount && sample < count; c++) {
    while (run + 1 < runCount && runFirst[run + 1] <= c + 1) run++;
    const spc = runSpc[run] ?? 0;
    let off = is64 ? u64(dv, chunkBox.start + 8 + c * 8) : dv.getUint32(chunkBox.start + 8 + c * 4);
    for (let k = 0; k < spc && sample < count; k++) {
      offsets[sample] = off;
      off += sizes[sample];
      sample++;
    }
  }
  if (sample !== count) throw unsupported('샘플 테이블이 일치하지 않음(손상된 파일)');
  const last = count - 1;
  const fileSize = blob.size;
  if (offsets[last] + sizes[last] > fileSize) {
    throw unsupported('파일이 중간에 잘렸거나 손상됨(미디어 데이터 부족)');
  }

  return {
    sizes,
    offsets,
    sampleRate: asc.sampleRate,
    channels: asc.channels,
    objectType: asc.objectType,
    freqIndex: asc.freqIndex,
    fileSize,
    brand: loc.brand,
  };
}
