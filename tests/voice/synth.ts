// Synthetic recording + fake model replies + fake embedder for the speaker-matching stage tests (no real voices).
import type { AudioSource, ChatRequest, LlmClient } from '../../src/types';
import type { Embedder } from '../../src/voice/embedder';
import type { PcmSource } from '../../src/voice/pcm';
import type { VoiceDeps } from '../../src/voice/runVoice';
import { buildMp4 } from '../audio/helpers';

/** A recording of `seconds` of fake AAC (valid sample table, 16 kHz, 1024-sample frames). */
export function fakeRecording(seconds: number, name = 'meeting.m4a'): AudioSource {
  const frames = Math.round((seconds * 16000) / 1024);
  const m = buildMp4({ frameSizes: Array.from({ length: frames }, () => 300), sampleRate: 16000, channels: 1 });
  return { blob: m.blob, name, lastModified: 1_700_000_000_000 };
}

let seed = 12345;
const rnd = (): number => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed;
};
/** Unique pseudo-text (random hangul syllables) so quality checks never see repetition. */
export const uniqueText = (n = 30): string => Array.from({ length: n }, () => String.fromCharCode(0xac00 + (rnd() % 2000))).join('');

/** Who really speaks at global time t: 8 s turns cycling over `speakers`. */
export const truthAt = (t: number, speakers = 3): number => Math.floor(t / 8) % speakers;

export const clock = (s: number): string => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

export interface PlanFacts {
  segStarts: number[];
  leads: number[];
  segSeconds: number[];
}

/**
 * Fake model: answers the k-th request with utterances every 8 s of its clip. `label(seg, truth)` gives the label the
 * "model" used (e.g. a swap in the second segment). Requests are matched to segments by call order.
 */
export function fakeTranscriber(opts: PlanFacts & { label: (seg: number, truth: number) => string; speakers?: number }): {
  llm: LlmClient;
  calls: () => number;
} {
  let n = 0;
  const llm: LlmClient = {
    async chat(_req: ChatRequest) {
      const seg = n++;
      const lead = opts.leads[seg];
      const offset = opts.segStarts[seg] - lead;
      const lines: string[] = [];
      for (let t = Math.ceil((opts.segStarts[seg] + 0.5 - 1) / 8) * 8 + 1; t < opts.segStarts[seg] + opts.segSeconds[seg] - 4; t += 8) {
        lines.push(`[${clock(t - offset)}] ${opts.label(seg, truthAt(t - 1, opts.speakers ?? 3))}: ${uniqueText()}`);
      }
      return { text: `${lines.join('\n')}\n===ROSTER===\n화자1 — a\n화자2 — b\n화자3 — c` };
    },
  };
  return { llm, calls: () => n };
}

const BASE = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
  [0.7, 0.7, 0],
];

/** PCM = [speaker id, start time]; the embedder turns it into a unit vector near that speaker's axis. */
export function fakePcm(speakers = 3): PcmSource {
  return {
    async read(a, b) {
      return new Float32Array([truthAt((a + b) / 2, speakers), a]);
    },
  };
}

export function fakeEmbedder(opts: { throwAt?: number; delayMs?: number } = {}): Embedder & { calls: number; disposed: boolean } {
  const e = {
    calls: 0,
    disposed: false,
    async embed(pcm: Float32Array): Promise<Float32Array> {
      e.calls++;
      if (opts.throwAt !== undefined && e.calls === opts.throwAt) throw new Error('embedder crashed');
      if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
      const v = new Float32Array(16);
      BASE[pcm[0]].forEach((x, i) => (v[i] = x));
      v[3 + (Math.floor(pcm[1] * 7919) % 10)] += 0.05; // small deterministic jitter
      let s = 0;
      for (const x of v) s += x * x;
      s = Math.sqrt(s);
      return v.map((x) => x / s);
    },
    dispose() {
      e.disposed = true;
    },
  };
  return e;
}

export function fakeVoiceDeps(o: { prepare?: VoiceDeps['prepare']; load?: () => Promise<Embedder>; speakers?: number } = {}): VoiceDeps & { loads: number } {
  const d = {
    loads: 0,
    modelId: 'testmodel',
    prepare: o.prepare ?? (async () => ({ ok: true as const })),
    load: async () => {
      d.loads++;
      return o.load ? o.load() : fakeEmbedder();
    },
    pcm: () => fakePcm(o.speakers ?? 3),
  };
  return d;
}
