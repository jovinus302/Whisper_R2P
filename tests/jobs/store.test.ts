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

describe('JobStore.forgetProcessedNote / deleteJob', () => {
  it('forgets every fingerprint of a note and deletes one job record', async () => {
    const io = new FakeIO();
    const store = new JobStore(io, 'plug');
    await store.recordProcessed('a', 'R2P/x.md');
    await store.recordProcessed('b', 'R2P/x.md');
    await store.recordProcessed('c', 'R2P/y.md');
    expect((await store.forgetProcessedNote('R2P/x.md')).sort()).toEqual(['a', 'b']);
    expect(await store.isProcessed('a')).toBeNull();
    expect(await store.isProcessed('c')).toBe('R2P/y.md');
    expect(await store.forgetProcessedNote('R2P/x.md')).toEqual([]);
    await store.deleteJob('nope'); // no-op
    io.files.set('plug/jobs/j.json', '{}');
    await store.deleteJob('j');
    expect(io.files.has('plug/jobs/j.json')).toBe(false);
  });
});

describe('JobStore.splitSegment', () => {
  /** Splits item `index` of a 100-frame-per-segment plan into two halves of 50 frames. */
  const halves = (p: SegmentPlan, index: number) => {
    const it = p.items[index];
    const mid = (it.firstFrame + it.lastFrame) / 2;
    return [
      { ...it, endSec: it.startSec + 450, lastFrame: mid, splitDepth: 1 },
      { ...it, startSec: it.startSec + 450, leadOverlapSec: 3, firstFrame: mid - 3, lastFrame: it.lastFrame, splitDepth: 1 },
    ];
  };

  it('renumbers items and later results, sets basePlan once and clears the stitched transcript', async () => {
    const io = new FakeIO();
    const store = new JobStore(io, 'plug');
    const p = plan(3);
    const job = await store.createJob('fp', 'a.m4a', p);
    await store.saveSegmentResult(job, tr(0));
    await store.saveSegmentResult(job, tr(2));
    await store.setStitched(job, { utterances: [], durationSec: 1, model: 'm', source: 'gateway', gaps: [] });
    await store.completeJob(job);
    await store.setVoice(job, { algo: 'a', model: 'm', status: 'applied', labels: [[], [], []] });
    expect(job.voice?.v).toBe(1);

    await store.splitSegment(job, 1, halves(p, 1), 'size');
    expect(job.voice).toBeUndefined();
    expect(job.plan.items.map((i) => i.index)).toEqual([0, 1, 2, 3]);
    expect(job.segments.map((s) => s.index)).toEqual([0, 1, 2, 3]);
    expect(job.segments.map((s) => s.status)).toEqual(['done', 'pending', 'pending', 'done']);
    expect(job.segments[1].splitFrom).toEqual({ index: 1, reason: 'size' });
    expect(job.segments[3].result?.index).toBe(3);
    expect(job.segments[3].result?.rawText).toBe('t2');
    expect(job.stitched).toBeNull();
    expect(job.completedAt).toBeUndefined();
    expect(job.basePlan).toEqual(p);

    // a second split keeps the first basePlan
    await store.splitSegment(job, 3, halves(job.plan, 3), 'timeout');
    expect(job.basePlan).toEqual(p);
    expect(job.plan.items).toHaveLength(5);
    const reloaded = (await store.loadJob('fp'))!;
    expect(reloaded.plan).toEqual(job.plan);
    expect(reloaded.segments.map((s) => s.index)).toEqual([0, 1, 2, 3, 4]);
  });

  it('planMatches compares with the base plan after a split, so a resume still matches', async () => {
    const store = new JobStore(new FakeIO(), 'plug');
    const p = plan(3);
    const job = await store.createJob('fp', 'a.m4a', p);
    expect(planMatches(job, p)).toBe(true);
    await store.splitSegment(job, 0, halves(p, 0), 'size');
    expect(planMatches(job, p)).toBe(true);
    expect(planMatches(job, plan(3, 800))).toBe(false);
  });

  it('rejects sub-items that do not tile the original range', async () => {
    const store = new JobStore(new FakeIO(), 'plug');
    const p = plan(2);
    const job = await store.createJob('fp', 'a.m4a', p);
    const [a, b] = halves(p, 0);
    await expect(store.splitSegment(job, 0, [a], 'size')).rejects.toThrow();
    await expect(store.splitSegment(job, 0, [{ ...a, firstFrame: 5 }, b], 'size')).rejects.toThrow();
    await expect(store.splitSegment(job, 0, [a, { ...b, lastFrame: 99 }], 'size')).rejects.toThrow();
    await expect(store.splitSegment(job, 0, [a, { ...b, startSec: a.startSec }], 'size')).rejects.toThrow();
    await expect(store.splitSegment(job, 7, [a, b], 'size')).rejects.toThrow();
    expect(job.plan.items).toHaveLength(2); // nothing changed
    expect(job.basePlan).toBeUndefined();
  });

  it('keepFirstResult stores the first sub-segment as done with its new index', async () => {
    const store = new JobStore(new FakeIO(), 'plug');
    const p = plan(3);
    const job = await store.createJob('fp', 'a.m4a', p);
    await store.splitSegment(job, 1, halves(p, 1), 'salvage', tr(1));
    expect(job.segments[1]).toMatchObject({ status: 'done', splitFrom: { index: 1, reason: 'salvage' } });
    expect(job.segments[1].result?.index).toBe(1);
    expect(job.segments[2]).toMatchObject({ status: 'pending', index: 2 });
    expect(pendingSegments(job)).toEqual([0, 2, 3]);
  });

  it('keeps learnedMaxBytes as the smallest value and caps the history at 10 entries', async () => {
    const store = new JobStore(new FakeIO(), 'plug');
    const job = await store.createJob('fp', 'a.m4a', plan(1));
    await store.setLearnedMaxBytes(job, 9000.7);
    await store.setLearnedMaxBytes(job, 12000);
    expect(job.learnedMaxBytes).toBe(9000);
    for (let i = 0; i < 12; i++) await store.noteHistory(job, 0, `o${i}`, i === 11 ? ['collapsed'] : undefined);
    expect(job.segments[0].history).toHaveLength(10);
    expect(job.segments[0].history?.at(-1)).toMatchObject({ outcome: 'o11', flags: ['collapsed'] });
  });
});
