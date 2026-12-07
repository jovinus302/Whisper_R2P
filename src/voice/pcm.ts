// Decoding of recording ranges to mono 16 kHz float PCM inside the WebView (no ffmpeg): ADTS clips built from the sample
// table (`clipItem` + `readSegment`) go through decodeAudioData (native decode + resample), with a WebCodecs fallback.
import { clipItem, readSegment } from '../audio';
import type { AudioInfo, AudioSource } from '../types';

const SR = 16000;
/** Seconds decoded before a clip and dropped (AAC priming / overlap). */
const PRE_ROLL = 0.25;

export interface PcmSource {
  /** Mono 16 kHz samples in [-1, 1] for [startSec, endSec) of the recording. */
  read(startSec: number, endSec: number): Promise<Float32Array>;
}

export type Decoder = (bytes: Uint8Array, sampleRate: number, channels: number, objectType: number) => Promise<Float32Array>;

export async function viaDecodeAudioData(bytes: Uint8Array): Promise<Float32Array> {
  const ctx = new OfflineAudioContext(1, 1, SR);
  const ab = await ctx.decodeAudioData(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
  const n = ab.length;
  const out = new Float32Array(n);
  const chans = ab.numberOfChannels;
  for (let c = 0; c < chans; c++) {
    const d = ab.getChannelData(c);
    for (let i = 0; i < n; i++) out[i] += d[i] / chans;
  }
  if (ab.sampleRate !== SR) throw new Error(`decoded at ${ab.sampleRate} Hz, expected ${SR}`);
  return out;
}

// WebCodecs fallback: raw AAC frames (ADTS headers stripped) -> AudioData -> resample with an OfflineAudioContext.
export async function viaWebCodecs(bytes: Uint8Array, sampleRate: number, channels: number, objectType: number): Promise<Float32Array> {
  const W = globalThis as unknown as { AudioDecoder?: new (init: unknown) => any; EncodedAudioChunk?: new (init: unknown) => unknown };
  if (!W.AudioDecoder || !W.EncodedAudioChunk) throw new Error('WebCodecs AudioDecoder unavailable');
  const freqs = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
  const fi = freqs.indexOf(sampleRate);
  const asc = new Uint8Array(2);
  asc[0] = (objectType << 3) | (fi >> 1);
  asc[1] = ((fi & 1) << 7) | (channels << 3);
  const pcm: Float32Array[] = [];
  let frames = 0;
  const dec = new W.AudioDecoder({
    output: (d: { numberOfFrames: number; copyTo(dst: Float32Array, o: unknown): void; close(): void }) => {
      const f = new Float32Array(d.numberOfFrames);
      d.copyTo(f, { planeIndex: 0, format: 'f32-planar' });
      pcm.push(f);
      frames += f.length;
      d.close();
    },
    error: (e: unknown) => {
      throw e;
    },
  });
  dec.configure({ codec: 'mp4a.40.2', sampleRate, numberOfChannels: channels, description: asc });
  let t = 0;
  for (let p = 0; p + 7 <= bytes.length; ) {
    const len = ((bytes[p + 3] & 3) << 11) | (bytes[p + 4] << 3) | (bytes[p + 5] >> 5);
    dec.decode(new W.EncodedAudioChunk({ type: 'key', timestamp: Math.round((t * 1e6) / sampleRate), data: bytes.subarray(p + 7, p + len) }));
    t += 1024;
    p += len;
  }
  await dec.flush();
  dec.close();
  const src = new Float32Array(frames);
  let o = 0;
  for (const f of pcm) {
    src.set(f, o);
    o += f.length;
  }
  const outLen = Math.round((frames * SR) / sampleRate);
  const ctx = new OfflineAudioContext(1, outLen, SR);
  const buf = ctx.createBuffer(1, frames, sampleRate);
  buf.copyToChannel(src, 0);
  const node = ctx.createBufferSource();
  node.buffer = buf;
  node.connect(ctx.destination);
  node.start();
  return (await ctx.startRendering()).getChannelData(0).slice();
}


/** Reads ranges of a recording: decodeAudioData first, WebCodecs when the first attempt fails (remembered). */
export function createWebPcmSource(source: AudioSource, info: AudioInfo): PcmSource {
  let decoder: Decoder = (b) => viaDecodeAudioData(b);
  let decided = false;
  const decode = async (start: number, end: number, dec: Decoder): Promise<Float32Array> => {
    const s0 = Math.max(0, start - PRE_ROLL);
    const seg = await readSegment(source, info, clipItem(info, s0, end));
    const pcm = await dec(seg.bytes, info.sampleRate, info.channels, 2);
    const from = Math.round((start - seg.plan.startSec) * SR);
    const to = from + Math.round((end - start) * SR);
    return pcm.slice(Math.max(0, from), Math.min(pcm.length, to));
  };
  return {
    async read(start, end) {
      if (!decided) {
        try {
          const out = await decode(start, end, decoder);
          decided = true;
          return out;
        } catch {
          decoder = viaWebCodecs;
          decided = true;
        }
      }
      return decode(start, end, decoder);
    },
  };
}
