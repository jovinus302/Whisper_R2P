// Developer benchmark for the voice-embedding runtime (Stage B spike). Compiled in only when the build defines
// __R2P_VOICE_BENCH__ (esbuild.config.mjs reads R2P_VOICE_BENCH=1); normal builds tree-shake it away.
// It decodes synthetic units from a recording in the vault, embeds them in a Web Worker and reports numbers only.
import type { App } from 'obsidian';
import { clipItem, inspectAudio, readSegment, releaseAudio } from '../audio';
import { WorkerEmbedder } from './embedder';
import { viaDecodeAudioData, viaWebCodecs, type Decoder } from './pcm';
import { VOICE_WORKER_SOURCE } from './workerSource';

export interface BenchOptions {
  audio: string; // vault path of an m4a (synthetic audio only)
  dir: string; // plugin voice folder holding ort.wasm and the model
  model?: string; // model file name, default campplus.onnx
  everySec?: number; // unit spacing, default 14 (about 0.57 x of the duration is embedded)
  chunkSec?: number; // default 8
  maxMinutes?: number; // limit the audio range, default whole file
  parityRef?: string; // vault path of {clips:[{start,end,emb}]} computed on the PC from ffmpeg-decoded audio
  skipThroughput?: boolean;
  decode?: 'auto' | 'decode' | 'webcodecs';
  preRoll?: number; // seconds decoded before a clip and dropped (AAC priming), default 0.25
}

let PRE_ROLL = 0.25;
const SR = 16000;
const cos = (a: ArrayLike<number>, b: ArrayLike<number>): number => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
};

export async function runVoiceBench(app: App, o: BenchOptions): Promise<Record<string, unknown>> {
  const ad = app.vault.adapter;
  const res: Record<string, unknown> = { startedAt: new Date().toISOString() };
  const perf = performance as unknown as { memory?: { usedJSHeapSize: number; totalJSHeapSize: number } };
  const heap = (): number | null => (perf.memory ? Math.round(perf.memory.usedJSHeapSize / 1e6) : null);
  res.heapMbStart = heap();
  res.ua = navigator.userAgent;
  res.crossOriginIsolated = (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated;
  res.hasSharedArrayBuffer = typeof SharedArrayBuffer !== 'undefined';

  // main-thread blocking
  const long: number[] = [];
  let po: PerformanceObserver | null = null;
  try {
    po = new PerformanceObserver((l) => l.getEntries().forEach((e) => long.push(Math.round(e.duration))));
    po.observe({ entryTypes: ['longtask'] });
  } catch {
    res.longTaskObserver = 'unsupported';
  }
  let maxLag = 0;
  let last = performance.now();
  const lagTimer = window.setInterval(() => {
    const n = performance.now();
    maxLag = Math.max(maxLag, n - last - 50);
    last = n;
  }, 50);

  const t0 = performance.now();
  const wasm = await ad.readBinary(`${o.dir}/ort.wasm`);
  const model = await ad.readBinary(`${o.dir}/${o.model ?? 'campplus.onnx'}`);
  res.assetReadMs = Math.round(performance.now() - t0);
  res.assetBytes = { wasm: wasm.byteLength, model: model.byteLength };

  const t1 = performance.now();
  const emb = await WorkerEmbedder.create(VOICE_WORKER_SOURCE, wasm, model);
  res.workerCreateMs = Math.round(performance.now() - t1);
  res.modelLoadInWorkerMs = Math.round(emb.stats.loadMs);
  res.heapMbAfterLoad = heap();

  const file = new File([await ad.readBinary(o.audio)], 'bench.m4a', { lastModified: 0 });
  const source = { blob: file, name: file.name, lastModified: 0 };
  const info = await inspectAudio(source);
  res.audio = { durationSec: Math.round(info.durationSec), sampleRate: info.sampleRate, channels: info.channels, bytes: file.size };

  PRE_ROLL = o.preRoll ?? 0.25;
  const dpath = o.decode ?? 'auto';
  let decoder: Decoder = (b) => viaDecodeAudioData(b);
  let decoderName = 'decodeAudioData';
  const decodeRange = async (start: number, end: number, dec: Decoder): Promise<Float32Array> => {
    const s0 = Math.max(0, start - PRE_ROLL);
    const seg = await readSegment(source, info, clipItem(info, s0, end));
    // clipItem snaps to frames; the actual first frame time is plan.startSec
    const pcm = await dec(seg.bytes, info.sampleRate, info.channels, 2);
    const from = Math.round((start - seg.plan.startSec) * SR);
    const to = from + Math.round((end - start) * SR);
    return pcm.slice(Math.max(0, from), Math.min(pcm.length, to));
  };
  try {
    if (dpath === 'webcodecs') throw new Error('forced');
    await decodeRange(10, 18, decoder);
  } catch (e) {
    res.decodeAudioDataError = e instanceof Error ? e.message : String(e);
    if (dpath === 'decode') throw e;
    decoder = viaWebCodecs;
    decoderName = 'webcodecs';
    await decodeRange(10, 18, decoder);
  }
  res.decodePath = decoderName;

  // B1: parity with PC decoding
  if (o.parityRef) {
    const ref = JSON.parse(await ad.read(o.parityRef)) as { clips: { start: number; end: number; emb: number[] }[] };
    const cs: number[] = [];
    const each: number[] = [];
    for (const c of ref.clips) {
      const pcm = await decodeRange(c.start, c.end, decoder);
      const e = await emb.embed(pcm);
      cs.push(cos(e, c.emb));
      each.push(+cos(e, c.emb).toFixed(4));
    }
    cs.sort((a, b) => a - b);
    res.parityEach = each;
    res.parity = { n: cs.length, cosMin: +cs[0].toFixed(5), cosMedian: +cs[cs.length >> 1].toFixed(5), cosMax: +cs[cs.length - 1].toFixed(5) };
  }

  // B3-B5: throughput over the whole range
  if (!o.skipThroughput) {
    const every = o.everySec ?? 14;
    const chunk = o.chunkSec ?? 8;
    const limit = Math.min(info.durationSec, (o.maxMinutes ?? 1e9) * 60);
    const units: [number, number][] = [];
    for (let s = 1; s + chunk <= limit; s += every) units.push([s, s + chunk]);
    const embMs0 = emb.stats.embedMs;
    const calls0 = emb.stats.calls;
    let decMs = 0;
    const tr = performance.now();
    let next: Promise<Float32Array> | null = null;
    const pull = async (i: number): Promise<Float32Array> => {
      const t = performance.now();
      const p = await decodeRange(units[i][0], units[i][1], decoder);
      decMs += performance.now() - t;
      return p;
    };
    if (units.length) next = pull(0);
    for (let i = 0; i < units.length; i++) {
      const pcm = await next!;
      next = i + 1 < units.length ? pull(i + 1) : null;
      await emb.embed(pcm);
    }
    const wall = performance.now() - tr;
    const audioSec = units.length * chunk;
    res.throughput = {
      units: units.length,
      embeddedSec: audioSec,
      wallMs: Math.round(wall),
      wallMin: +(wall / 60000).toFixed(2),
      decodeMsTotal: Math.round(decMs),
      workerEmbedMsTotal: Math.round(emb.stats.embedMs - embMs0),
      workerMsPerEmbeddedSec: +(((emb.stats.embedMs - embMs0) / audioSec)).toFixed(1),
      wallMsPerEmbeddedSec: +(wall / audioSec).toFixed(1),
      calls: emb.stats.calls - calls0,
    };
    res.heapMbAfterRun = heap();
  }

  emb.dispose();
  releaseAudio(info);
  window.clearInterval(lagTimer);
  po?.disconnect();
  res.mainThread = { longTasks: long.length, maxLongTaskMs: long.length ? Math.max(...long) : 0, over500: long.filter((x) => x > 500).length, maxTimerLagMs: Math.round(maxLag) };
  res.heapMbEnd = heap();
  res.finishedAt = new Date().toISOString();
  return res;
}
