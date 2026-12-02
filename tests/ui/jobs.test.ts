import { describe, expect, it } from 'vitest';
import { JobStore } from '../../src/jobs/store';
import { deleteJob, describeUnfinished, listUnfinishedJobs, relativeTime, toUnfinished, unfinishedDetail } from '../../src/ui/logic/jobs';
import { FakeIO } from '../app/helpers';

const DIR = '.obsidian/plugins/r2p-meeting-notes';
const PLAN = {
  items: [0, 1, 2].map((index) => ({ index, startSec: index * 60, endSec: index * 60 + 60 })),
} as never;
const seg = (index: number) => ({ index, startSec: 0, endSec: 1, utterances: [], rawText: '' }) as never;

describe('listUnfinishedJobs', () => {
  it('reads partially done jobs written by the real JobStore, newest first, skipping completed, corrupt and tmp files', async () => {
    const io = new FakeIO();
    let t = 1000;
    const store = new JobStore(io, DIR, () => t);
    const a = await store.createJob('fp-a', '회의A.m4a', PLAN);
    await store.saveSegmentResult(a, seg(0));
    await store.saveSegmentResult(a, seg(1));
    await store.markFailed(a, 2, 'boom');
    t = 2000;
    await store.createJob('fp-b', '회의B.m4a', PLAN);
    const done = await store.createJob('fp-c', '회의C.m4a', PLAN);
    await store.completeJob(done);
    io.files.set(`${DIR}/jobs/bad.json`, '{not json');
    io.files.set(`${DIR}/jobs/fp-z.json.tmp`, JSON.stringify({ version: 1, fingerprint: 'fp-z', segments: [] }));

    const jobs = await listUnfinishedJobs(io, DIR);
    expect(jobs.map((j) => j.fingerprint)).toEqual(['fp-b', 'fp-a']);
    expect(jobs[1]).toMatchObject({ fileName: '회의A.m4a', done: 2, failed: 1, total: 3, hasSummary: false });
  });

  it('returns [] when listing fails', async () => {
    const io = new FakeIO();
    io.list = async () => {
      throw new Error('io');
    };
    expect(await listUnfinishedJobs(io, DIR)).toEqual([]);
  });

  it('deleteJob removes the job file', async () => {
    const io = new FakeIO();
    const store = new JobStore(io, DIR);
    await store.createJob('fp-a', 'a.m4a', PLAN);
    await deleteJob(io, DIR, 'fp-a');
    expect(await listUnfinishedJobs(io, DIR)).toEqual([]);
  });
});

describe('toUnfinished / describe', () => {
  it('rejects malformed and completed jobs', () => {
    expect(toUnfinished(null)).toBeNull();
    expect(toUnfinished({ version: 2, segments: [] })).toBeNull();
    expect(toUnfinished({ version: 1, fingerprint: 'x', segments: [], completedAt: 5 })).toBeNull();
  });

  it('describes progress and the summary-only state', () => {
    const now = 10 * 24 * 3600 * 1000;
    const j = { fingerprint: 'f', fileName: '회의.m4a', done: 7, failed: 0, total: 12, hasSummary: false, updatedAt: now - 2 * 24 * 3600 * 1000 };
    expect(describeUnfinished(j, now)).toBe('회의.m4a · 12개 구간 중 7개 완료 · 2일 전');
    expect(describeUnfinished({ ...j, hasSummary: true }, now)).toBe('회의.m4a · 노트 저장만 남음 · 2일 전');
  });

  it('labels a job of an already processed recording as an update of an existing meeting', () => {
    const now = 10 * 24 * 3600 * 1000;
    const j = { fingerprint: 'f', fileName: '회의.m4a', done: 1, failed: 0, total: 4, hasSummary: false, updatedAt: now, reprocess: true };
    expect(describeUnfinished(j, now)).toBe('회의.m4a · 기존 회의 다시 처리 중 · 4개 구간 중 1개 완료 · 방금');
  });

  it('relativeTime boundaries', () => {
    expect(relativeTime(1000, 1000 + 59_000)).toBe('방금');
    expect(relativeTime(0, 60_000)).toBe('1분 전');
    expect(relativeTime(0, 59 * 60_000)).toBe('59분 전');
    expect(relativeTime(0, 60 * 60_000)).toBe('1시간 전');
    expect(relativeTime(0, 24 * 3600_000)).toBe('1일 전');
  });
});

describe('server stop reason', () => {
  it('shows why an unfinished job stopped', () => {
    const base = { version: 1, fingerprint: 'f', fileName: 'a.m4a', segments: [{ status: 'done' }, { status: 'pending' }], summary: null, updatedAt: Date.now() };
    const plain = toUnfinished(base)!;
    expect(unfinishedDetail(plain, Date.now())).not.toContain('서버 오류');
    const stopped = toUnfinished({ ...base, stopReason: 'server' })!;
    expect(unfinishedDetail(stopped, Date.now())).toContain('서버 오류로 멈춤');
  });
});
