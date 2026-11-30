import { describe, expect, it } from 'vitest';
import { JobFileIO, JobStore, pendingSegments, planMatches } from '../../src/jobs/store';
import type { SegmentPlan, SegmentTranscript } from '../../src/types';

class FakeIO implements JobFileIO {
  files = new Map<string, string>();
  log: string[] = [];
  async read(p: string) {
    return this.files.get(p) ?? null;
  }
  async write(p: string, c: string) {
    this.log.push(`write ${p}`);
    this.files.set(p, c);
  }
  async rename(from: string, to: string) {
    this.log.push(`rename ${from} -> ${to}`);
    const c = this.files.get(from);
    if (c === undefined) throw new Error('missing');
    this.files.delete(from);
    this.files.set(to, c);
  }
  async remove(p: string) {
    this.files.delete(p);
  }
  async list(folder: string) {
    return [...this.files.keys()].filter((k) => k.startsWith(folder + '/') && !k.slice(folder.length + 1).includes('/'));
  }
  async mkdirp() {}
}

const plan = (n: number, max = 900): SegmentPlan => ({
  maxSegmentSeconds: max,
  overlapSeconds: 3,
  items: Array.from({ length: n }, (_, i) => ({
    index: i,
    startSec: i * max,
    endSec: (i + 1) * max,
    leadOverlapSec: i ? 3 : 0,
    firstFrame: i * 100,
    lastFrame: (i + 1) * 100,
  })),
});

const tr = (index: number): SegmentTranscript => ({
  index,
  utterances: [{ startSec: 0, speaker: null, text: `t${index}` }],
  rawText: `t${index}`,
  model: 'm',
});

const DAY = 24 * 3600 * 1000;

describe('JobStore', () => {
  it('creates a job with pending segments and loads it back', async () => {
    const io = new FakeIO();
    const store = new JobStore(io, 'plug', () => 1000);
    const job = await store.createJob('fp1', 'a.m4a', plan(3));
    expect(job.segments.map((s) => s.status)).toEqual(['pending', 'pending', 'pending']);
    const loaded = await store.loadJob('fp1');
    expect(loaded?.fileName).toBe('a.m4a');
    expect(io.files.has('plug/jobs/fp1.json')).toBe(true);
    expect(await store.loadJob('nope')).toBeNull();
  });

  it('writes atomically via temp file then rename', async () => {
    const io = new FakeIO();
    const store = new JobStore(io, 'plug');
    await store.createJob('fp', 'a.m4a', plan(1));
    expect(io.log).toEqual(['write plug/jobs/fp.json.tmp', 'rename plug/jobs/fp.json.tmp -> plug/jobs/fp.json']);
    expect([...io.files.keys()].some((k) => k.endsWith('.tmp'))).toBe(false);
  });

  it('saves per-segment results and resume skips done segments', async () => {
    const io = new FakeIO();
    const store = new JobStore(io, 'plug');
    const job = await store.createJob('fp', 'a.m4a', plan(3));
    await store.saveSegmentResult(job, tr(0));
    await store.markFailed(job, 1, 'boom');
    const resumed = (await store.loadJob('fp'))!;
    expect(resumed.segments[0].status).toBe('done');
    expect(resumed.segments[0].result?.rawText).toBe('t0');
    expect(resumed.segments[1]).toMatchObject({ status: 'failed', error: 'boom', attempts: 1 });
    expect(pendingSegments(resumed)).toEqual([1, 2]);
    await store.saveSegmentResult(resumed, tr(1));
    expect(resumed.segments[1].error).toBeUndefined();
    expect(pendingSegments(resumed)).toEqual([2]);
  });

  it('serialises concurrent saves without losing results', async () => {
    const io = new FakeIO();
    const store = new JobStore(io, 'plug');
    const job = await store.createJob('fp', 'a.m4a', plan(4));
    await Promise.all([0, 1, 2, 3].map((i) => store.saveSegmentResult(job, tr(i))));
    const loaded = (await store.loadJob('fp'))!;
    expect(loaded.segments.every((s) => s.status === 'done')).toBe(true);
  });

  it('detects plan mismatch', async () => {
    const store = new JobStore(new FakeIO(), 'plug');
    const job = await store.createJob('fp', 'a.m4a', plan(3));
    expect(planMatches(job, plan(3))).toBe(true);
    expect(planMatches(job, plan(3, 600))).toBe(false);
    expect(planMatches(job, plan(2))).toBe(false);
  });

  it('stores summary, notes and completion', async () => {
    const store = new JobStore(new FakeIO(), 'plug', () => 5);
    const job = await store.createJob('fp', 'a.m4a', plan(1));
    await store.setSummary(job, { title: 'x' });
    await store.setNotes(job, ['R2P/a.md']);
    await store.completeJob(job);
    const loaded = (await store.loadJob('fp'))!;
    expect(loaded.summary).toEqual({ title: 'x' });
    expect(loaded.notes).toEqual(['R2P/a.md']);
    expect(loaded.completedAt).toBe(5);
  });

  it('returns null for a corrupt job file', async () => {
    const io = new FakeIO();
    io.files.set('plug/jobs/bad.json', '{not json');
    expect(await new JobStore(io, 'plug').loadJob('bad')).toBeNull();
  });

  it('cleans up completed >7 days and failed/unfinished >30 days', async () => {
    const io = new FakeIO();
    let t = 0;
    const store = new JobStore(io, 'plug', () => t);
    const mk = async (fp: string, at: number, opts: { done?: boolean; fail?: boolean }) => {
      t = at;
      const job = await store.createJob(fp, fp, plan(1));
      if (opts.fail) await store.markFailed(job, 0, 'x');
      if (opts.done) await store.completeJob(job);
    };
    await mk('doneOld', 0, { done: true });
    await mk('doneNew', 8 * DAY, { done: true });
    await mk('failOld', 0, { fail: true });
    await mk('failNew', 20 * DAY, { fail: true });
    // day 12: only doneOld (12d > 7d) goes; failOld (12d < 30d) stays
    expect(await store.cleanup(12 * DAY)).toBe(1);
    expect(await store.loadJob('doneOld')).toBeNull();
    expect(await store.loadJob('failOld')).not.toBeNull();
    // day 35: failOld (35d) and doneNew (27d) go; failNew (15d) stays
    expect(await store.cleanup(35 * DAY)).toBe(2);
    expect(await store.loadJob('failOld')).toBeNull();
    expect(await store.loadJob('doneNew')).toBeNull();
    expect(await store.loadJob('failNew')).not.toBeNull();
  });

  it('tracks processed fingerprints', async () => {
    const io = new FakeIO();
    const store = new JobStore(io, 'plug');
    expect(await store.isProcessed('fp')).toBeNull();
    await store.recordProcessed('fp', 'R2P/a.md');
    await store.recordProcessed('fp2', 'R2P/b.md');
    expect(await store.isProcessed('fp')).toBe('R2P/a.md');
    expect(await new JobStore(io, 'plug').isProcessed('fp2')).toBe('R2P/b.md');
  });
});
