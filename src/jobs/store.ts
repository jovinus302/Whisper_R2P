import type { AudioCacheMeta } from './audioCache';
import type { SegmentPlan, SegmentPlanItem, SegmentTranscript, Transcript } from '../types';
import { clonePlain } from '../platform/clone';

/** Minimal text-file IO used by the job store (Obsidian adapter in prod, in-memory fake in tests). */
export interface JobFileIO {
  read(path: string): Promise<string | null>;
  write(path: string, content: string): Promise<void>;
  /** Moves a file, replacing the destination if it exists. */
  rename(from: string, to: string): Promise<void>;
  remove(path: string): Promise<void>;
  /** Full paths of files directly under the folder (empty when the folder is missing). */
  list(folder: string): Promise<string[]>;
  mkdirp(folder: string): Promise<void>;
}

export type SegmentStatus = 'pending' | 'done' | 'failed';

export type SplitReason = 'size' | 'timeout' | 'quality' | 'salvage';

/** Max entries kept in `SegmentState.history`. */
const HISTORY_MAX = 10;

export interface SegmentState {
  index: number;
  status: SegmentStatus;
  attempts: number;
  result?: SegmentTranscript;
  error?: string;
  /** Set on sub-segments made by `splitSegment`: the index (at split time) of the segment they came from. */
  splitFrom?: { index: number; reason: SplitReason };
  /** Decisions taken for this segment (retry, split, accepted-flagged), newest last, for diagnostics. */
  history?: Array<{ outcome: string; flags?: string[]; at: number }>;
}

/**
 * Result of the speaker-matching stage (src/voice). Labels only: voice embeddings are never stored. Cleared whenever a
 * segment result changes (saveSegmentResult, splitSegment), because the labels depend on all of them.
 */
export interface JobVoice {
  v: 1;
  /** Algorithm + parameter hash; stored labels of another algorithm are recomputed. */
  algo: string;
  /** Hash prefix of the model file. */
  model: string;
  status: 'applied' | 'kept-model' | 'skipped' | 'failed';
  reason?: string;
  /** Per segment position, per utterance: the voice label or null (keep the model's label). Only when applied. */
  labels?: (string | null)[][];
  stats?: Record<string, number>;
  at: number;
}

export interface JobState {
  version: 1;
  fingerprint: string;
  fileName: string;
  plan: SegmentPlan;
  /** The plan as first computed; set on the first split so a fresh plan from the same settings still matches. */
  basePlan?: SegmentPlan;
  /** Largest request size (bytes) believed to be accepted, learned from a refused upload (Fallback A). */
  learnedMaxBytes?: number;
  segments: SegmentState[];
  stitched: Transcript | null;
  /** Speaker matching by voice (see JobVoice); absent = not run for the current segment results. */
  voice?: JobVoice;
  summary: unknown;
  notes: string[];
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
  /** Why the job was left unfinished, when the plugin knows ('server' = the server stayed unavailable). Cleared by progress. */
  stopReason?: 'server';
  /** Temporary copy of the source audio kept while the job is unfinished (deleted when it finishes or is discarded). */
  audioCache?: AudioCacheMeta;
}

export const COMPLETED_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
export const FAILED_MAX_AGE_MS = 30 * 24 * 3600 * 1000;

/** True when the freshly computed plan equals the stored one, or the one it started from before any split. */
export function planMatches(job: JobState, plan: SegmentPlan): boolean {
  return JSON.stringify(job.basePlan ?? job.plan) === JSON.stringify(plan);
}

/** Indexes of segments that still need transcription (pending or failed). */
export function pendingSegments(job: JobState): number[] {
  return job.segments.filter((s) => s.status !== 'done').map((s) => s.index);
}

/** Resumable job state persisted as text JSON under `<pluginDir>/jobs/`. Never stores audio (see AudioCache for the temporary copy). */
export class JobStore {
  private readonly jobsDir: string;
  private readonly processedPath: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly io: JobFileIO,
    pluginDir: string,
    private readonly now: () => number = () => Date.now(),
  ) {
    this.jobsDir = `${pluginDir}/jobs`;
    this.processedPath = `${pluginDir}/processed.json`;
  }

  private jobPath(fingerprint: string): string {
    return `${this.jobsDir}/${fingerprint}.json`;
  }

  /** Serialises writes so concurrent segment saves never interleave. */
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async atomicWrite(path: string, content: string): Promise<void> {
    const tmp = `${path}.tmp`;
    await this.io.write(tmp, content);
    await this.io.rename(tmp, path);
  }

  private persist(job: JobState): Promise<void> {
    job.updatedAt = this.now();
    const content = JSON.stringify(job);
    return this.enqueue(async () => {
      await this.io.mkdirp(this.jobsDir);
      await this.atomicWrite(this.jobPath(job.fingerprint), content);
    });
  }

  async loadJob(fingerprint: string): Promise<JobState | null> {
    const raw = await this.io.read(this.jobPath(fingerprint));
    if (raw === null) return null;
    try {
      const job = JSON.parse(raw) as JobState;
      return job && job.version === 1 && Array.isArray(job.segments) ? job : null;
    } catch {
      return null; // corrupt file: treat as missing
    }
  }

  async createJob(fingerprint: string, fileName: string, plan: SegmentPlan): Promise<JobState> {
    const t = this.now();
    const job: JobState = {
      version: 1,
      fingerprint,
      fileName,
      plan,
      segments: plan.items.map((it) => ({ index: it.index, status: 'pending', attempts: 0 })),
      stitched: null,
      summary: null,
      notes: [],
      createdAt: t,
      updatedAt: t,
    };
    await this.persist(job);
    return job;
  }

  private segment(job: JobState, index: number): SegmentState {
    const seg = job.segments.find((s) => s.index === index);
    if (!seg) throw new Error(`Unknown segment index ${index}`);
    return seg;
  }

  async saveSegmentResult(job: JobState, result: SegmentTranscript): Promise<void> {
    const seg = this.segment(job, result.index);
    seg.status = 'done';
    seg.attempts += 1;
    seg.result = result;
    delete seg.error;
    delete job.stopReason;
    delete job.voice;
    await this.persist(job);
  }

  /** Stores (or clears) the result of the speaker-matching stage. */
  async setVoice(job: JobState, voice: Omit<JobVoice, 'at' | 'v'> | null): Promise<void> {
    if (voice === null) delete job.voice;
    else job.voice = { v: 1, ...voice, at: this.now() };
    await this.persist(job);
  }

  /** Marks the job as stopped because the server was unavailable (or clears the mark). */
  async setStopReason(job: JobState, reason: 'server' | null): Promise<void> {
    if (reason === null) delete job.stopReason;
    else job.stopReason = reason;
    await this.persist(job);
  }

  async markFailed(job: JobState, index: number, error: string): Promise<void> {
    const seg = this.segment(job, index);
    seg.status = 'failed';
    seg.attempts += 1;
    seg.error = error;
    await this.persist(job);
  }

  /** Appends a diagnostic entry to a segment's history (kept to the last 10) and persists. */
  async noteHistory(job: JobState, index: number, outcome: string, flags?: string[]): Promise<void> {
    const seg = this.segment(job, index);
    const h = seg.history ?? [];
    h.push({ outcome, ...(flags && flags.length > 0 ? { flags } : {}), at: this.now() });
    seg.history = h.slice(-HISTORY_MAX);
    await this.persist(job);
  }

  /** Records the learned request-size ceiling (kept as the smallest value seen) and persists. */
  async setLearnedMaxBytes(job: JobState, bytes: number): Promise<void> {
    job.learnedMaxBytes = Math.min(job.learnedMaxBytes ?? Infinity, Math.floor(bytes));
    await this.persist(job);
  }

  /**
   * Replaces the plan item at `index` by `subItems` (same frame range, in order) in one atomic persist. Items and segment
   * states after it are renumbered. With `keepFirstResult` the first sub-segment is stored as done (salvaged prefix).
   * The plan as first computed is kept once as `basePlan`, so resuming with a freshly planned recording still matches.
   */
  async splitSegment(
    job: JobState,
    index: number,
    subItems: SegmentPlanItem[],
    reason: SplitReason,
    keepFirstResult?: SegmentTranscript,
  ): Promise<void> {
    const pos = job.plan.items.findIndex((it) => it.index === index);
    if (pos < 0) throw new Error(`Unknown segment index ${index}`);
    const item = job.plan.items[pos];
    if (subItems.length < 2) throw new Error('A split needs at least two sub-segments');
    if (subItems[0].firstFrame !== item.firstFrame || subItems[subItems.length - 1].lastFrame !== item.lastFrame) {
      throw new Error('Sub-segments must cover the original frame range');
    }
    for (let k = 0; k < subItems.length; k++) {
      const s = subItems[k];
      if (!(s.firstFrame < s.lastFrame)) throw new Error('Empty sub-segment');
      if (k > 0 && !(s.startSec > subItems[k - 1].startSec)) throw new Error('Sub-segment starts must increase');
    }
    const stateAt = job.segments.findIndex((s) => s.index === index);
    if (stateAt < 0) throw new Error(`Unknown segment index ${index}`);

    job.basePlan ??= clonePlain(job.plan);
    const shift = subItems.length - 1;
    const items = [...job.plan.items.slice(0, pos), ...subItems, ...job.plan.items.slice(pos + 1)].map((it) => ({ ...it }));
    items.forEach((it, i) => (it.index = i));
    const subStates: SegmentState[] = subItems.map((_, k) => ({
      index: pos + k,
      status: 'pending',
      attempts: 0,
      splitFrom: { index, reason },
    }));
    if (keepFirstResult) {
      subStates[0] = {
        ...subStates[0],
        status: 'done',
        attempts: 1,
        result: { ...keepFirstResult, index: pos },
      };
    }
    const after = job.segments.slice(stateAt + 1).map((s) => ({
      ...s,
      index: s.index + shift,
      ...(s.result ? { result: { ...s.result, index: s.result.index + shift } } : {}),
    }));
    job.plan = { ...job.plan, items };
    job.segments = [...job.segments.slice(0, stateAt), ...subStates, ...after];
    job.stitched = null;
    delete job.voice;
    delete job.completedAt;
    await this.persist(job);
  }

  async setStitched(job: JobState, stitched: Transcript): Promise<void> {
    job.stitched = stitched;
    await this.persist(job);
  }

  async setSummary(job: JobState, summary: unknown): Promise<void> {
    job.summary = summary;
    if (summary !== null) delete job.stopReason;
    await this.persist(job);
  }

  async setNotes(job: JobState, notes: string[]): Promise<void> {
    job.notes = notes;
    await this.persist(job);
  }

  /** Records (or clears) where the temporary audio copy of this job is. */
  async setAudioCache(job: JobState, meta: AudioCacheMeta | null): Promise<void> {
    if (meta === null) delete job.audioCache;
    else job.audioCache = meta;
    await this.persist(job);
  }

  async completeJob(job: JobState): Promise<void> {
    job.completedAt = this.now();
    delete job.audioCache;
    await this.persist(job);
  }

  /** Removes completed jobs older than 7 days and unfinished/failed jobs older than 30 days. Returns removed count. */
  async cleanup(now: number = this.now()): Promise<number> {
    const files = (await this.io.list(this.jobsDir)).filter((f) => f.endsWith('.json'));
    let removed = 0;
    for (const file of files) {
      const raw = await this.io.read(file);
      let job: JobState | null = null;
      try {
        job = raw === null ? null : (JSON.parse(raw) as JobState);
      } catch {
        job = null;
      }
      const stale = !job
        ? true
        : now - (job.completedAt ?? job.updatedAt) >
          (job.completedAt !== undefined ? COMPLETED_MAX_AGE_MS : FAILED_MAX_AGE_MS);
      if (stale) {
        await this.io.remove(file);
        removed++;
      }
    }
    return removed;
  }

  // ---- processed index: fingerprint -> note path ----

  private async readProcessed(): Promise<Record<string, string>> {
    const raw = await this.io.read(this.processedPath);
    if (raw === null) return {};
    try {
      const v = JSON.parse(raw) as unknown;
      return v && typeof v === 'object' ? (v as Record<string, string>) : {};
    } catch {
      return {};
    }
  }

  /** Returns the note path recorded for this fingerprint, or null. */
  async isProcessed(fingerprint: string): Promise<string | null> {
    return (await this.readProcessed())[fingerprint] ?? null;
  }

  async recordProcessed(fingerprint: string, notePath: string): Promise<void> {
    await this.enqueue(async () => {
      const map = await this.readProcessed();
      map[fingerprint] = notePath;
      await this.atomicWrite(this.processedPath, JSON.stringify(map, null, 2));
    });
  }

  /** Removes processed-index entries pointing at notePath (any fingerprint). Returns the removed fingerprints. */
  async forgetProcessedNote(notePath: string): Promise<string[]> {
    return this.enqueue(async () => {
      const map = await this.readProcessed();
      const gone = Object.keys(map).filter((fp) => map[fp] === notePath);
      if (gone.length === 0) return [];
      for (const fp of gone) delete map[fp];
      await this.atomicWrite(this.processedPath, JSON.stringify(map, null, 2));
      return gone;
    });
  }

  /** Deletes the job record of fingerprint; no-op when absent. */
  async deleteJob(fingerprint: string): Promise<void> {
    await this.enqueue(async () => {
      if ((await this.io.read(this.jobPath(fingerprint))) === null) return;
      await this.io.remove(this.jobPath(fingerprint));
    });
  }
}
