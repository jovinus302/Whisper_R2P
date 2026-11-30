import type { SegmentPlan, SegmentTranscript, Transcript } from '../types';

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

export interface SegmentState {
  index: number;
  status: SegmentStatus;
  attempts: number;
  result?: SegmentTranscript;
  error?: string;
}

export interface JobState {
  version: 1;
  fingerprint: string;
  fileName: string;
  plan: SegmentPlan;
  segments: SegmentState[];
  stitched: Transcript | null;
  summary: unknown;
  notes: string[];
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
}

export const COMPLETED_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
export const FAILED_MAX_AGE_MS = 30 * 24 * 3600 * 1000;

/** True when the stored plan equals the freshly computed one (same segmentation). */
export function planMatches(job: JobState, plan: SegmentPlan): boolean {
  return JSON.stringify(job.plan) === JSON.stringify(plan);
}

/** Indexes of segments that still need transcription (pending or failed). */
export function pendingSegments(job: JobState): number[] {
  return job.segments.filter((s) => s.status !== 'done').map((s) => s.index);
}

/** Resumable job state persisted as text JSON under `<pluginDir>/jobs/`. Never stores audio. */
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
    await this.persist(job);
  }

  async markFailed(job: JobState, index: number, error: string): Promise<void> {
    const seg = this.segment(job, index);
    seg.status = 'failed';
    seg.attempts += 1;
    seg.error = error;
    await this.persist(job);
  }

  async setStitched(job: JobState, stitched: Transcript): Promise<void> {
    job.stitched = stitched;
    await this.persist(job);
  }

  async setSummary(job: JobState, summary: unknown): Promise<void> {
    job.summary = summary;
    await this.persist(job);
  }

  async setNotes(job: JobState, notes: string[]): Promise<void> {
    job.notes = notes;
    await this.persist(job);
  }

  async completeJob(job: JobState): Promise<void> {
    job.completedAt = this.now();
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
}
