import { describe, expect, it } from 'vitest';
import { inspectAudio, planSegments, readSegment, releaseAudio } from '../../src/audio';
import { createLlmClient } from '../../src/gateway';
import { OutageController } from '../../src/gateway/outage';
import { JobStore, type JobFileIO } from '../../src/jobs/store';
import { transcribeRecording } from '../../src/pipeline/transcribeRecording';
import { DEFAULT_SETTINGS, type ChatRequest, type HttpRequest, type HttpResponse, type LlmClient } from '../../src/types';
import { fixtureSource } from '../audio/helpers';
import { FakeClock, settle } from '../gateway/outageHelpers';

class FakeIO implements JobFileIO {
  files = new Map<string, string>();
  async read(p: string) {
    return this.files.get(p) ?? null;
  }
  async write(p: string, c: string) {
    this.files.set(p, c);
  }
  async rename(from: string, to: string) {
    const c = this.files.get(from)!;
    this.files.delete(from);
    this.files.set(to, c);
  }
  async remove(p: string) {
    this.files.delete(p);
  }
  async list(folder: string) {
    return [...this.files.keys()].filter((k) => k.startsWith(folder + '/'));
  }
  async mkdirp() {}
}

const settings = { ...DEFAULT_SETTINGS, maxSegmentSeconds: 8, overlapSeconds: 3 };
const audioLen = (r: ChatRequest): number => {
  const c = r.messages[0].content;
  const a = typeof c === 'string' ? undefined : c.find((p) => p.type === 'audio');
  return a && a.type === 'audio' ? a.bytes.length : -1;
};

/** A real gateway client + outage controller over a fake server that goes down when a given segment is requested. */
async function setup(totalMs: number) {
  const source = fixtureSource('tone-silence.m4a');
  const info = await inspectAudio(source);
  const plan = planSegments(info, { maxSegmentSeconds: 8, maxSegmentBytes: settings.maxSegmentBytes, overlapSeconds: 3 });
  const lenToIndex = new Map<number, number>();
  for (const it of plan.items) lenToIndex.set((await readSegment(source, info, it)).bytes.length, it.index);
  const leads = plan.items.map((it) => it.leadOverlapSec);
  releaseAudio(info);

  const clock = new FakeClock();
  const cancelled = { v: false };
  const ctrl = new OutageController({ clock, totalMs: () => totalMs, isCancelled: () => cancelled.v });
  ctrl.beginRun();
  const server = { up: true, downFromSegment: -1 };
  const requested: number[] = [];
  let probes = 0;
  let current = -1;
  const http = async (r: HttpRequest): Promise<HttpResponse> => {
    if (r.method === 'GET') {
      probes++;
      return server.up ? { status: 200, headers: {}, text: '{"data":[]}' } : { status: 503, headers: {}, text: '{}' };
    }
    if (server.downFromSegment >= 0 && current === server.downFromSegment && server.up) server.up = false;
    requested.push(current);
    if (!server.up) return { status: 503, headers: {}, text: JSON.stringify({ error: { code: 'auth_unavailable' } }) };
    const lead = leads[current];
    const text =
      `[00:${String(Math.floor(lead + 1)).padStart(2, '0')}] 화자1: 사과 수확 일정을 확정합니다 번호${current}1\n` +
      `[00:${String(Math.floor(lead + 3)).padStart(2, '0')}] 화자2: 배송 지연 문제를 해결하겠습니다 번호${current}2\n` +
      '===ROSTER===\n화자1 — 진행자\n화자2 — 참석자';
    return { status: 200, headers: {}, text: JSON.stringify({ choices: [{ message: { content: text } }] }) };
  };
  const real = createLlmClient(http, { baseUrl: 'https://gw.example.test', apiKey: 'sk-test' }, { sleep: async () => undefined, maxAttempts: 2, outage: ctrl });
  const llm: LlmClient = {
    chat: (req) => {
      current = lenToIndex.get(audioLen(req)) ?? -1;
      return real.chat(req);
    },
  };
  return { source, clock, ctrl, server, requested, probes: () => probes, llm, cancelled };
}

describe('transcription while the server is down', () => {
  it('waits in the middle of the recording and then continues without redoing finished segments', async () => {
    const t = await setup(60 * 60_000);
    t.server.downFromSegment = 2;
    const io = new FakeIO();
    const jobs = new JobStore(io, 'plugin');
    let done = false;
    const run = transcribeRecording({ llm: t.llm, jobs, settings }, t.source, { outageGaveUp: () => t.ctrl.exhausted }).then((r) => {
      done = true;
      return r;
    });
    await settle();
    await settle();
    expect(done).toBe(false);
    expect(t.ctrl.state).toMatchObject({ kind: 'server', status: 503, attempt: 1 });
    expect(t.requested).toEqual([0, 1, 2, 2]); // two quick attempts for segment 2, then it waits
    const stored = JSON.parse([...io.files.values()][0]) as { segments: { status: string }[] };
    expect(stored.segments.map((s) => s.status)).toEqual(['done', 'done', 'pending', 'pending']);

    await t.clock.advance(30_000); // probe fails
    expect(t.probes()).toBe(1);
    expect(t.requested).toEqual([0, 1, 2, 2]); // nothing was uploaded
    t.server.up = true;
    t.server.downFromSegment = -1;
    await t.clock.advance(60_000);
    const r = await run;
    expect(r.status).toBe('done');
    expect(t.requested).toEqual([0, 1, 2, 2, 2, 3]); // segments 0 and 1 were never asked again
  }, 20000);

  it('gives up when the time is used up: the segment fails, later ones are not tried, the result is partial', async () => {
    const t = await setup(90_000);
    t.server.downFromSegment = 1;
    const jobs = new JobStore(new FakeIO(), 'plugin');
    const run = transcribeRecording({ llm: t.llm, jobs, settings }, t.source, { outageGaveUp: () => t.ctrl.exhausted });
    await settle();
    await settle();
    await t.clock.advance(30_000);
    await t.clock.advance(60_000);
    const r = await run;
    expect(r.status).toBe('partial');
    if (r.status !== 'partial') return;
    expect(t.ctrl.exhausted).toBe(true);
    expect(t.requested.filter((i) => i === 2 || i === 3)).toEqual([]);
    expect(r.failed.map((f) => f.index)).toEqual([1, 2, 3]);
    expect(r.failed[0].error).toMatch(/Gateway server \(HTTP 503\)/);
    expect(r.job.segments[0].status).toBe('done');
  }, 20000);

  it('cancelling during the wait stops the run as cancelled and keeps the finished segments', async () => {
    const t = await setup(60 * 60_000);
    t.server.downFromSegment = 1;
    const jobs = new JobStore(new FakeIO(), 'plugin');
    const ac = new AbortController();
    const run = transcribeRecording({ llm: t.llm, jobs, settings }, t.source, { signal: ac.signal, outageGaveUp: () => t.ctrl.exhausted });
    await settle();
    await settle();
    expect(t.ctrl.state).not.toBeNull();
    ac.abort();
    t.cancelled.v = true;
    t.ctrl.cancel();
    const r = await run;
    expect(r.status).toBe('cancelled');
    if (r.status !== 'cancelled') return;
    expect(r.job.segments[0].status).toBe('done');
    expect(t.ctrl.exhausted).toBe(false);
  }, 20000);
});

describe('job stop reason', () => {
  it('is stored by setStopReason and cleared when a segment finishes', async () => {
    const jobs = new JobStore(new FakeIO(), 'plugin');
    const plan = { items: [{ index: 0, startSec: 0, endSec: 8, leadOverlapSec: 0, firstFrame: 0, lastFrame: 10 }], maxSegmentSeconds: 8, overlapSeconds: 3 };
    const job = await jobs.createJob('fp1', 'a.m4a', plan);
    await jobs.setStopReason(job, 'server');
    expect((await jobs.loadJob('fp1'))?.stopReason).toBe('server');
    await jobs.saveSegmentResult(job, { index: 0, utterances: [], rawText: '', model: 'm' });
    expect((await jobs.loadJob('fp1'))?.stopReason).toBeUndefined();
  });
});
