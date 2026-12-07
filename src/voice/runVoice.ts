// The speaker-matching stage: transcript parts -> units -> PCM -> embeddings -> unify -> labels per utterance.
// Embeddings live only in memory for the duration of the call (biometric data; never stored or sent).
import type { AudioInfo, AudioSource, SegmentPlanItem, Utterance } from '../types';
import { normalizeText } from '../transcript/stitch';
import type { Embedder } from './embedder';
import { P3 } from './params';
import type { PcmSource } from './pcm';
import { buildUnits, type VoiceUtt } from './turns';
import { unify, utteranceKey, type UnifyStats } from './unify';

/** A transcribed part as the stage needs it: where it sits in the plan and its utterances. */
export interface VoicePart {
  /** Position of the segment in job.segments / job.plan.items. */
  pos: number;
  item: SegmentPlanItem;
  utterances: Utterance[];
}

export type VoiceSkipReason = 'no-model' | 'declined' | 'user' | 'few-speakers' | 'not-applicable' | string;

export interface VoiceOutcome {
  status: 'applied' | 'kept-model' | 'skipped' | 'failed' | 'cancelled';
  reason?: string;
  /** Per segment position, per utterance: `화자N` or null (keep the model's label). Only when applied. */
  labels?: (string | null)[][];
  stats?: Record<string, number>;
}

export interface VoiceDeps {
  /** Hash prefix of the pinned model (job.voice.model). */
  modelId: string;
  /** Makes sure the model files can be used (may download after asking the user). Called before transcription starts. */
  prepare(): Promise<{ ok: true } | { ok: false; reason: string; message?: string }>;
  /** Reads and verifies the files and starts the embedder. Throws when a file is not valid. */
  load(): Promise<Embedder>;
  pcm(source: AudioSource, info: AudioInfo): PcmSource;
}

/** Algorithm identifier stored in job.voice: a change of the parameters invalidates stored labels. */
export const VOICE_ALGO = `v3:${hash(JSON.stringify(P3))}`;

function hash(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(16);
}

const MAX_SPAN_SEC = 30;

/** Utterances of all parts in the form the unifier reads (numbers and the model's own label only). */
export function collectUtterances(parts: VoicePart[]): VoiceUtt[] {
  const out: VoiceUtt[] = [];
  for (const p of parts) {
    const off = p.item.startSec - p.item.leadOverlapSec;
    const us = p.utterances;
    us.forEach((u, i) => {
      const g = off + u.startSec;
      const nxt = i + 1 < us.length ? off + us[i + 1].startSec : p.item.endSec;
      out.push({
        seg: p.pos,
        i,
        g,
        end: Math.min(nxt, g + MAX_SPAN_SEC, p.item.endSec),
        lead: g < p.item.startSec,
        lab: u.speaker ?? '?',
        n: normalizeText(u.text).length,
      });
    });
  }
  return out;
}

/** Number of distinct model labels (null counts as one) over all parts. */
export function labelsUsed(parts: VoicePart[]): number {
  const s = new Set<string>();
  for (const p of parts) for (const u of p.utterances) s.add(u.speaker ?? '?');
  return s.size;
}

export interface RunVoiceOptions {
  embedder: Embedder;
  pcm: PcmSource;
  cancelled?: () => boolean;
  /** The user pressed "건너뛰기". */
  skipped?: () => boolean;
  onProgress?: (done: number, total: number) => void;
  /** One embedding that takes longer than this fails the stage (default 120 s). */
  stallMs?: number;
}

const withTimeout = <T>(p: Promise<T>, ms: number, what: string): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what} timed out`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });

export async function runVoice(parts: VoicePart[], o: RunVoiceOptions): Promise<VoiceOutcome> {
  const utts = collectUtterances(parts);
  const units = buildUnits(utts);
  const todo = units.filter((u) => u.chunk !== null);
  const emb = new Map<number, Float32Array>();
  const t0 = Date.now();
  let embeddedSec = 0;
  const stall = o.stallMs ?? 120_000;
  o.onProgress?.(0, todo.length);
  const read = (k: number): Promise<Float32Array> => {
    const [a, b] = todo[k].chunk!;
    return o.pcm.read(a, b);
  };
  try {
    let next: Promise<Float32Array> | null = todo.length > 0 ? read(0) : null;
    next?.catch(() => undefined);
    for (let k = 0; k < todo.length; k++) {
      if (o.cancelled?.()) return { status: 'cancelled' };
      if (o.skipped?.()) return { status: 'skipped', reason: 'user' };
      const pcm = await withTimeout(next!, stall, 'decode');
      next = k + 1 < todo.length ? read(k + 1) : null;
      next?.catch(() => undefined);
      const [a, b] = todo[k].chunk!;
      embeddedSec += b - a;
      emb.set(todo[k].id, await withTimeout(o.embedder.embed(pcm), stall, 'embed'));
      o.onProgress?.(k + 1, todo.length);
    }
  } catch (e) {
    if (o.cancelled?.()) return { status: 'cancelled' };
    return { status: 'failed', reason: e instanceof Error ? e.message : String(e) };
  }
  if (o.cancelled?.()) return { status: 'cancelled' };
  if (o.skipped?.()) return { status: 'skipped', reason: 'user' };
  const embMs = Date.now() - t0;
  const r = unify(utts, units, emb);
  const stats = numbers(r.stats);
  stats.embeddedSec = Math.round(embeddedSec);
  stats.embedMs = embMs;
  stats.unitCount = units.length;
  if (r.status !== 'applied' || !r.labels) {
    return { status: r.status === 'kept-model' ? 'kept-model' : 'skipped', reason: r.reason ?? undefined, stats };
  }
  const labels: (string | null)[][] = [];
  const maxPos = parts.reduce((m, p) => Math.max(m, p.pos), -1);
  for (let pos = 0; pos <= maxPos; pos++) labels.push([]);
  for (const p of parts) {
    labels[p.pos] = p.utterances.map((_, i) => {
      const v = r.labels!.get(utteranceKey(p.pos, i));
      return v ? `화자${v.replace(/^V/, '')}` : null;
    });
  }
  return { status: 'applied', labels, stats };
}

function numbers(s: UnifyStats): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(s)) if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
  return out;
}

/** Copies of the parts with the voice labels applied (the job's stored segment results are never changed). */
export function applyVoiceLabels<T extends { index: number; utterances: Utterance[] }>(
  parts: { part: T; pos: number }[],
  labels: (string | null)[][],
): T[] {
  return parts.map(({ part, pos }) => {
    const l = labels[pos];
    if (!l || l.length !== part.utterances.length) return part;
    return { ...part, utterances: part.utterances.map((u, i) => (l[i] ? { ...u, speaker: l[i] } : u)) };
  });
}
