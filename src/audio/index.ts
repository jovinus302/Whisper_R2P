/**
 * Audio module: inspect an m4a (AAC-LC) recording and cut it into uploadable
 * ADTS/AAC segments without decoding or re-encoding.
 *
 * Sample-table carrier (important): `AudioInfo` (src/types.ts contract) carries no
 * per-frame data, but planning needs frame sizes and reading needs frame offsets.
 * `inspectAudio` therefore parses the index once and stores the sample table in an
 * internal module-level cache keyed by `info.fingerprint`. `planSegments` and
 * `readSegment` look the table up there; if it is missing (never inspected, or
 * released with `releaseAudio`) they throw a Korean error asking the caller to call
 * `inspectAudio` again. Call `releaseAudio(info)` when done with a recording to
 * free the table (about 12 bytes per AAC frame, ~4 MB per hour at 48 kHz).
 *
 * Notes:
 * - Only the index is read (`BlobLike.slice(..).arrayBuffer()`); `moov` may be at the file end.
 * - Segment k's `firstFrame` starts `leadOverlapSec` before its true start; `lastFrame` is exclusive.
 * - Segments may be up to ~2x30 s longer than the nominal length because cuts move to quiet spots.
 * - `AudioSegment.fileName` is 1-based: `segment-001.aac` for plan index 0.
 */
import type { AudioInfo, AudioSegment, AudioSource, BlobLike, SegmentPlan, SegmentPlanItem } from '../types';
import { AudioFormatError, parseMp4Index, type SampleTable } from './mp4';

export type { AudioInfo, AudioSegment, AudioSource, BlobLike, SegmentPlan, SegmentPlanItem } from '../types';
export { AudioFormatError } from './mp4';

const FRAME_SAMPLES = 1024;
const FINGERPRINT_EDGE = 1024 * 1024;
const SEARCH_RADIUS_SEC = 30;
/** A window must be at least this much (relative) below the mean window size to count as "quiet". */
const FLAT_THRESHOLD = 0.05;
/** Max bytes fetched per slice() call in readSegment (bounds temporary memory). */
const MAX_READ_CHUNK = 4 * 1024 * 1024;

const tables = new Map<string, SampleTable>();

function getTable(info: AudioInfo): SampleTable {
  const t = tables.get(info.fingerprint);
  if (!t) {
    throw new AudioFormatError(
      '오디오 인덱스 정보가 없습니다. inspectAudio를 다시 호출해 파일을 먼저 분석해 주세요.',
    );
  }
  return t;
}

/** Free the cached sample table of a recording. */
export function releaseAudio(info: AudioInfo): void {
  tables.delete(info.fingerprint);
}

async function readRange(blob: BlobLike, start: number, end: number): Promise<Uint8Array> {
  const e = Math.min(end, blob.size);
  if (e <= start) return new Uint8Array(0);
  return new Uint8Array(await blob.slice(start, e).arrayBuffer());
}

async function computeFingerprint(source: AudioSource, durationSec: number): Promise<string> {
  const size = source.blob.size;
  const first = await readRange(source.blob, 0, FINGERPRINT_EDGE);
  const last = await readRange(source.blob, Math.max(0, size - FINGERPRINT_EDGE), size);
  const data = new Uint8Array(24 + first.length + last.length);
  const dv = new DataView(data.buffer);
  dv.setFloat64(0, size);
  dv.setFloat64(8, durationSec);
  dv.setFloat64(16, source.lastModified);
  data.set(first, 24);
  data.set(last, 24 + first.length);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Read only the index of an m4a/AAC-LC file and cache its sample table. */
export async function inspectAudio(source: AudioSource): Promise<AudioInfo> {
  const table = await parseMp4Index(source.blob);
  const frameCount = table.sizes.length;
  const durationSec = (frameCount * FRAME_SAMPLES) / table.sampleRate;
  const fingerprint = await computeFingerprint(source, durationSec);
  tables.set(fingerprint, table);
  return {
    container: 'm4a',
    codec: 'aac',
    durationSec,
    sampleRate: table.sampleRate,
    channels: table.channels,
    frameCount,
    bytesPerSecond: source.blob.size / durationSec,
    fingerprint,
  };
}

export interface PlanOptions {
  maxSegmentSeconds: number;
  maxSegmentBytes: number;
  overlapSeconds: number;
}

/** Deterministic segmentation plan; cuts snap to the quietest 1 s window near each target. */
export function planSegments(info: AudioInfo, opts: PlanOptions): SegmentPlan {
  const { sizes } = getTable(info);
  const n = sizes.length;
  const fd = FRAME_SAMPLES / info.sampleRate;
  const duration = n * fd;
  const byBytes = Math.floor((0.8 * opts.maxSegmentBytes) / info.bytesPerSecond);
  const segLen = Math.min(opts.maxSegmentSeconds, byBytes);
  if (!(segLen >= 1)) {
    throw new AudioFormatError('세그먼트 길이 제한이 너무 작습니다. 설정의 최대 세그먼트 크기/길이를 늘려 주세요.');
  }
  const plan = (items: SegmentPlanItem[]): SegmentPlan => ({
    items,
    maxSegmentSeconds: opts.maxSegmentSeconds,
    overlapSeconds: opts.overlapSeconds,
  });

  if (duration <= segLen) {
    return plan([{ index: 0, startSec: 0, endSec: duration, leadOverlapSec: 0, firstFrame: 0, lastFrame: n }]);
  }

  const windowFrames = Math.max(1, Math.round(1 / fd));
  const half = Math.floor(windowFrames / 2);
  const radius = Math.min(SEARCH_RADIUS_SEC, segLen / 4);
  const segCount = Math.ceil(duration / segLen);
  const cuts: number[] = [0]; // cut frame indices
  for (let k = 1; k < segCount; k++) {
    const target = k * segLen;
    const targetFrame = Math.round(target / fd);
    const lo = Math.max(half, Math.ceil((target - radius) / fd), cuts[k - 1] + 1);
    const hi = Math.min(n - (windowFrames - half), Math.floor((target + radius) / fd));
    let cut = Math.min(Math.max(targetFrame, 1), n - 1);
    if (hi >= lo) {
      const sums: number[] = [];
      let sum = 0;
      for (let i = lo - half; i < lo - half + windowFrames; i++) sum += sizes[i];
      let bestSum = Infinity;
      let bestFrame = lo;
      let total = 0;
      for (let c = lo; c <= hi; c++) {
        if (c > lo) sum += sizes[c - half + windowFrames - 1] - sizes[c - half - 1];
        sums.push(sum);
        total += sum;
        if (sum < bestSum || (sum === bestSum && Math.abs(c - targetFrame) < Math.abs(bestFrame - targetFrame))) {
          bestSum = sum;
          bestFrame = c;
        }
      }
      const mean = total / sums.length;
      const flat = mean === 0 || bestSum >= mean * (1 - FLAT_THRESHOLD);
      if (!flat) cut = bestFrame;
      else cut = Math.min(Math.max(targetFrame, lo), hi);
    }
    cuts.push(cut);
  }
  cuts.push(n);

  const leadFrames = Math.ceil(opts.overlapSeconds / fd);
  const items: SegmentPlanItem[] = [];
  for (let k = 0; k < segCount; k++) {
    const start = cuts[k];
    const first = k === 0 ? 0 : Math.max(cuts[k - 1], start - leadFrames);
    items.push({
      index: k,
      startSec: start * fd,
      endSec: cuts[k + 1] * fd,
      leadOverlapSec: (start - first) * fd,
      firstFrame: first,
      lastFrame: cuts[k + 1],
    });
  }
  return plan(items);
}

/**
 * A plan item covering [startSec, endSec) of the recording, for cutting a short clip with `readSegment` (no overlap, `index: -1`).
 * Frame indices are rounded and clamped to the recording; the range is never empty.
 */
export function clipItem(info: AudioInfo, startSec: number, endSec: number): SegmentPlanItem {
  const n = getTable(info).sizes.length;
  const fd = FRAME_SAMPLES / info.sampleRate;
  const first = Math.min(Math.max(0, Math.round(startSec / fd)), n - 1);
  const last = Math.min(Math.max(first + 1, Math.round(endSec / fd)), n);
  return { index: -1, startSec: first * fd, endSec: last * fd, leadOverlapSec: 0, firstFrame: first, lastFrame: last };
}

function adtsHeader(t: SampleTable, payloadLen: number, out: Uint8Array, at: number): void {
  const len = payloadLen + 7;
  const profile = t.objectType - 1;
  out[at] = 0xff;
  out[at + 1] = 0xf1; // MPEG-4, layer 0, no CRC
  out[at + 2] = (profile << 6) | (t.freqIndex << 2) | (t.channels >> 2);
  out[at + 3] = ((t.channels & 3) << 6) | (len >> 11);
  out[at + 4] = (len >> 3) & 0xff;
  out[at + 5] = ((len & 7) << 5) | 0x1f;
  out[at + 6] = 0xfc;
}

/** Read one segment's frames and wrap each in an ADTS header. */
export async function readSegment(
  source: AudioSource,
  info: AudioInfo,
  item: SegmentPlanItem,
): Promise<AudioSegment> {
  const t = getTable(info);
  if (source.blob.size !== t.fileSize) {
    throw new AudioFormatError('분석 당시와 파일 크기가 다릅니다. inspectAudio를 다시 호출해 주세요.');
  }
  const { firstFrame, lastFrame } = item;
  if (!(firstFrame >= 0 && lastFrame <= t.sizes.length && firstFrame < lastFrame)) {
    throw new AudioFormatError('잘못된 세그먼트 범위입니다.');
  }
  let total = 0;
  for (let i = firstFrame; i < lastFrame; i++) total += t.sizes[i] + 7;
  const out = new Uint8Array(total);

  let w = 0;
  let i = firstFrame;
  while (i < lastFrame) {
    // Coalesce contiguous frames into one read (bounded by MAX_READ_CHUNK).
    const runStart = t.offsets[i];
    let j = i;
    let runEnd = runStart;
    while (j < lastFrame && t.offsets[j] === runEnd && (j === i || runEnd - runStart + t.sizes[j] <= MAX_READ_CHUNK)) {
      runEnd += t.sizes[j];
      j++;
    }
    const bytes = await readRange(source.blob, runStart, runEnd);
    if (bytes.length !== runEnd - runStart) throw new AudioFormatError('파일에서 오디오 데이터를 읽지 못했습니다.');
    let r = 0;
    for (let f = i; f < j; f++) {
      const size = t.sizes[f];
      adtsHeader(t, size, out, w);
      out.set(bytes.subarray(r, r + size), w + 7);
      w += size + 7;
      r += size;
    }
    i = j;
  }

  return {
    plan: item,
    bytes: out,
    mime: 'audio/aac',
    fileName: `segment-${String(item.index + 1).padStart(3, '0')}.aac`,
  };
}
