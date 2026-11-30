import { describe, expect, it } from 'vitest';
import { segmentByteLength, inspectAudio, planSegments, releaseAudio } from '../../src/audio';
import { GatewayError } from '../../src/gateway/errors';
import { JobFileIO, JobStore } from '../../src/jobs/store';
import { transcribeRecording, type PipelineProgress } from '../../src/pipeline/transcribeRecording';
import { DEFAULT_SETTINGS, type AudioSource, type ChatRequest, type ChatResult, type LlmClient, type R2PSettings } from '../../src/types';
import { buildMp4, parseAdts } from '../audio/helpers';

const FD = 1024 / 48000;

class FakeIO implements JobFileIO {
  files = new Map<string, string>();
  async read(p: string) {
    return this.files.get(p) ?? null;
  }
  async write(p: string, c: string) {
    this.files.set(p, c);
  }
  async rename(from: string, to: string) {
    const c = this.files.get(from);
    if (c === undefined) throw new Error('missing');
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

/** A synthetic recording; frame sizes are pseudo-random so a request's audio identifies its frame range. */
function recording(seconds: number, base = 100): { source: AudioSource; sizes: number[] } {
  const n = Math.round((seconds * 48000) / 1024);
  let x = 123456789;
  const rnd = () => ((x ^= x << 13), (x ^= x >>> 17), (x ^= x << 5), (x >>> 0) / 4294967296);
  const sizes = Array.from({ length: n }, () => base + Math.floor(rnd() * 37));
  const m = buildMp4({ frameSizes: sizes });
  return { source: { blob: m.blob, name: 'synthetic.m4a', lastModified: 1 }, sizes };
}

const settings = (maxSegmentSeconds: number, extra: Partial<R2PSettings> = {}): R2PSettings => ({
  ...DEFAULT_SETTINGS,
  maxSegmentSeconds,
  overlapSeconds: 8,
  ...extra,
});

const SYLLABLES = Array.from('가나다라마바사아자차카타파하거너더러머버서어저처');
/** The line spoken at global second g: about 120 characters of pseudo-words, distinct per g so the stitcher can tell lines apart. */
const spoken = (g: number) => {
  let x = (g + 1) * 7919;
  const next = () => ((x = (x * 1103515245 + 12345) % 2147483648), x >> 8);
  const words = Array.from({ length: 26 }, () => Array.from({ length: 3 }, () => SYLLABLES[next() % SYLLABLES.length]).join(''));
  return `${words.join(' ')} 번호${String(g).padStart(5, '0')}`;
};
const mmss = (s: number) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

interface Clip {
  from: number; // first frame
  to: number; // last frame (exclusive)
  start: number; // seconds of the first frame
  len: number; // seconds
}

/** Fake gateway: finds the requested frame range from the ADTS frame lengths and answers with one line every 20 s. */
function fakeGateway(sizes: number[], handler?: (clip: Clip, call: number, req: ChatRequest) => ChatResult | Error | undefined) {
  const calls: Array<Clip & { req: ChatRequest }> = [];
  const llm: LlmClient = {
    async chat(req) {
      const c = req.messages[0].content;
      const audio = typeof c === 'string' ? undefined : c.find((p) => p.type === 'audio');
      if (!audio || audio.type !== 'audio') throw new Error('no audio');
      const lens = parseAdts(audio.bytes).map((f) => f.len - 7);
      let from = -1;
      for (let f = 0; f + lens.length <= sizes.length && from < 0; f++) {
        let ok = true;
        for (let k = 0; k < Math.min(lens.length, 12) && ok; k++) ok = sizes[f + k] === lens[k];
        if (ok && sizes[f + lens.length - 1] === lens[lens.length - 1]) from = f;
      }
      if (from < 0) throw new Error('unknown clip');
      const clip: Clip = { from, to: from + lens.length, start: from * FD, len: lens.length * FD };
      calls.push({ ...clip, req });
      const custom = handler?.(clip, calls.length, req);
      if (custom instanceof Error) throw custom;
      if (custom) return custom;
      return goodReply(clip);
    },
  };
  return { llm, calls };
}

/** One line every 20 s of meeting time, speaker alternating, then a roster. */
function goodReply(clip: Clip, until = clip.len): ChatResult {
  const lines: string[] = [];
  for (let g = Math.ceil(clip.start / 20) * 20; g < clip.start + until - 2; g += 20) {
    lines.push(`[${mmss(g - clip.start)}] 화자${((g / 20) % 2) + 1}: ${spoken(g)}`);
  }
  return { text: `${lines.join('\n')}\n===ROSTER===\n화자1 — 진행자\n화자2 — 참석자`, finishReason: 'stop' };
}
/** A reply that is one block (collapsed). */
const collapsedReply = (clip: Clip): ChatResult => ({ text: `[00:00] 화자1: ${spoken(Math.ceil(clip.start / 20) * 20)}\n===ROSTER===\n화자1 — 진행자` });

const textsOf = (r: { transcript: { utterances: Array<{ text: string }> } }) => r.transcript.utterances.map((u) => u.text).join('\n');
const countOf = (all: string, g: number) => all.split(`번호${String(g).padStart(5, '0')}`).length - 1;
/** Every 20 s line of the recording appears exactly once in the stitched text. */
function expectEveryLineOnce(all: string, seconds: number, skip: number[] = []) {
  for (let g = 0; g < seconds - 20; g += 20) {
    if (skip.includes(g)) continue;
    expect(countOf(all, g), `line at ${g}s`).toBe(1);
  }
}
const promptOf = (r: ChatRequest): string => {
  const c = r.messages[0].content;
  const t = typeof c === 'string' ? undefined : c.find((p) => p.type === 'text');
  return t && t.type === 'text' ? t.text : '';
};

const SEC = 900; // 3 segments at 300 s
const run = async (
  rec: ReturnType<typeof recording>,
  llm: LlmClient,
  io = new FakeIO(),
  opts: Parameters<typeof transcribeRecording>[2] = {},
  s = settings(300),
) => {
  const jobs = new JobStore(io, 'plugin');
  return { io, jobs, result: await transcribeRecording({ llm, jobs, settings: s }, rec.source, opts) };
};

describe('fallback A: size refused', () => {
  it('413 -> halves -> success, the byte ceiling is learned and later large segments are split before sending', async () => {
    const rec = recording(SEC);
    let refused = 0;
    const limit = 1_100_000;
    const { llm, calls } = fakeGateway(rec.sizes, (clip, _n, req) => {
      const c = req.messages[0].content;
      const a = typeof c === 'string' ? undefined : c.find((p) => p.type === 'audio');
      if (a && a.type === 'audio' && a.bytes.length > limit) {
        refused++;
        return new GatewayError('too_large', { status: 413, detail: 'request_too_large' });
      }
      return undefined;
    });
    const progress: PipelineProgress[] = [];
    const { result: r } = await run(rec, llm, new FakeIO(), { onProgress: (p) => progress.push(p) });
    expect(r.status).toBe('done');
    if (r.status !== 'done') return;
    expect(refused).toBe(1); // exactly one refused upload; the other large segments were split without being sent
    expect(r.job.plan.items.length).toBeGreaterThan(3);
    expect(r.job.learnedMaxBytes).toBeGreaterThan(0);
    expect(r.job.learnedMaxBytes!).toBeLessThan(2_000_000);
    expect(r.job.plan.items.map((i) => i.index)).toEqual(r.job.plan.items.map((_, i) => i));
    expect(r.job.segments.every((s) => s.status === 'done')).toBe(true);
    expect(r.job.basePlan?.items).toHaveLength(3);
    expect(progress.some((p) => p.note === 'split')).toBe(true);
    expect(Math.max(...progress.map((p) => p.segmentCount))).toBe(r.job.plan.items.length);
    expect(calls.length).toBe(r.job.plan.items.length + 1); // one request per final item plus the refused one
    expectEveryLineOnce(textsOf(r), SEC);
    expect(r.transcript.gaps).toEqual([]);
  });

  it('continuity after a split comes from the right predecessor and the stitch uses the new plan', async () => {
    const rec = recording(SEC);
    let first = true;
    const { llm, calls } = fakeGateway(rec.sizes, (clip) => {
      if (first && clip.len > 250) {
        first = false;
        return new GatewayError('too_large', { status: 413 });
      }
      return undefined;
    });
    const { result: r } = await run(rec, llm);
    expect(r.status).toBe('done');
    if (r.status !== 'done') return;
    // requests (in order): refused seg0, half A, half B, seg1, seg2
    expect(calls.map((c) => Math.round(c.len)).slice(0, 3)).toEqual([300, 150, 158]); // refused, half A, half B (with its 8 s lead)
    const halfB = calls[2];
    const halfA = calls[1];
    expect(halfB.start).toBeCloseTo(halfA.start + halfA.len - 8, 0); // starts with the repeated lead
    const p = promptOf(halfB.req);
    expect(p).toContain('continuation');
    expect(p).toContain(spoken(Math.floor((halfA.start + halfA.len - 25) / 20) * 20)); // a line from the end of half A
    expectEveryLineOnce(textsOf(r), SEC);
  });

  it('gives up after two levels of halving and returns a partial result', async () => {
    const rec = recording(SEC);
    const { llm } = fakeGateway(rec.sizes, () => new GatewayError('too_large', { status: 413 }));
    const { result: r } = await run(rec, llm);
    expect(r.status).toBe('partial');
    if (r.status !== 'partial') return;
    expect(Math.max(...r.job.plan.items.map((i) => i.splitDepth ?? 0))).toBeLessThanOrEqual(2);
    expect(r.failed.length).toBeGreaterThan(0);
    expect(r.failed[0].error).toContain('너무 커서');
  });

  it('never splits for errors that are not about size', async () => {
    for (const err of [new GatewayError('auth', { status: 401 }), new GatewayError('server', { status: 500 }), new GatewayError('rate_limited', { status: 429 }), new Error('boom')]) {
      const rec = recording(SEC);
      const { llm, calls } = fakeGateway(rec.sizes, () => err);
      const { result: r } = await run(rec, llm);
      expect(r.status).toBe('partial');
      if (r.status !== 'partial') return;
      expect(r.job.plan.items).toHaveLength(3);
      expect(r.job.basePlan).toBeUndefined();
      expect(calls).toHaveLength(3); // each segment tried once
    }
  });

  it('resume after a split requests only the pending sub-segments and still matches the plan', async () => {
    const rec = recording(SEC);
    const io = new FakeIO();
    let refusedOnce = false;
    const a = fakeGateway(rec.sizes, (clip) => {
      if (!refusedOnce && clip.len > 250) {
        refusedOnce = true;
        return new GatewayError('too_large', { status: 413 });
      }
      if (clip.start > 140 && clip.start < 160 + 8 && clip.len < 200) return new GatewayError('auth', { status: 401 }); // second half fails
      return undefined;
    });
    const { result: r1 } = await run(rec, a.llm, io);
    expect(r1.status).toBe('partial');
    if (r1.status !== 'partial') return;
    expect(r1.job.plan.items.length).toBeGreaterThan(3);

    const b = fakeGateway(rec.sizes);
    let asked = 0;
    const { result: r2 } = await run(rec, b.llm, io, { onPlanMismatch: async () => (asked++, 'abort') });
    expect(asked).toBe(0); // the fresh plan equals basePlan
    expect(r2.status).toBe('done');
    if (r2.status !== 'done') return;
    expect(b.calls.length).toBe(r1.failed.length + 0); // only the failed ones
    expectEveryLineOnce(textsOf(r2), SEC);
  });

  it('a refusal by message teaches no byte ceiling (only a real 413 does) but may still split', async () => {
    const rec = recording(SEC);
    let refused = 0;
    const { llm } = fakeGateway(rec.sizes, (clip) => {
      if (clip.len > 250 && refused < 1) {
        refused++;
        return new GatewayError('bad_request', { status: 400, detail: 'audio too long for this model' });
      }
      return undefined;
    });
    const { result: r } = await run(rec, llm);
    expect(r.status).toBe('done');
    if (r.status !== 'done') return;
    expect(r.job.plan.items.length).toBeGreaterThan(3); // it did split
    expect(r.job.learnedMaxBytes).toBeUndefined();
  });

  it('settings above the gateway ceiling are clamped: no planned segment exceeds 0.8 x 24 MB', async () => {
    const rec = recording(300, 8000); // about 375 KB/s: far above the byte limit for long segments
    const { llm } = fakeGateway(rec.sizes, () => new Error('stop'));
    const { result: r } = await run(rec, llm, new FakeIO(), {}, settings(1800, { maxSegmentBytes: 50_000_000 }));
    expect(r.status).toBe('partial');
    if (r.status !== 'partial') return;
    const info = await inspectAudio(rec.source);
    for (const it of r.job.plan.items) {
      expect(segmentByteLength(info, { ...it, firstFrame: it.firstFrame + Math.round(it.leadOverlapSec / FD) })).toBeLessThanOrEqual(0.8 * 24_000_000 + 1000);
    }
    expect(r.job.plan.items.length).toBeGreaterThan(1);
    releaseAudio(info);
    const info2 = await inspectAudio(rec.source);
    expect(planSegments(info2, { maxSegmentSeconds: 1800, maxSegmentBytes: 24_000_000, overlapSeconds: 8 }).items).toEqual(r.job.plan.items);
    releaseAudio(info2);
  });
});

describe('fallback B: truncated or collapsed replies', () => {
  it('truncated with a usable prefix re-requests only the remainder and the stitch has no duplicates', async () => {
    const rec = recording(SEC);
    const { llm, calls } = fakeGateway(rec.sizes, (clip, n) => (n === 1 ? goodReply(clip, 125) : undefined)); // seg0 stops after ~2 minutes
    const { result: r } = await run(rec, llm);
    expect(r.status).toBe('done');
    if (r.status !== 'done') return;
    expect(calls).toHaveLength(4); // seg0, remainder of seg0, seg1, seg2
    const remainder = calls[1];
    expect(remainder.start).toBeGreaterThan(80);
    expect(remainder.start).toBeLessThan(125);
    expect(remainder.start + remainder.len).toBeCloseTo(calls[0].start + calls[0].len, 0);
    expect(r.job.plan.items).toHaveLength(4);
    expect(r.job.segments[0].status).toBe('done');
    expect(r.job.segments[0].history?.map((h) => h.outcome)).toContain('salvage');
    expect(r.warnings).toBeUndefined();
    expect(r.transcript.gaps).toEqual([]);
    expectEveryLineOnce(textsOf(r), SEC);
  });

  it('collapsed then good: the retry is kept and nothing is split', async () => {
    const rec = recording(SEC);
    const progress: PipelineProgress[] = [];
    const { llm, calls } = fakeGateway(rec.sizes, (clip, n) => (n === 1 ? collapsedReply(clip) : undefined));
    const { result: r } = await run(rec, llm, new FakeIO(), { onProgress: (p) => progress.push(p) });
    expect(r.status).toBe('done');
    if (r.status !== 'done') return;
    expect(calls).toHaveLength(4); // seg0 twice, seg1, seg2
    expect(r.job.plan.items).toHaveLength(3);
    expect(progress.some((p) => p.note === 'retry')).toBe(true);
    expect(r.warnings).toBeUndefined();
    expect(r.job.segments[0].result?.quality?.flags).toEqual([]);
    expectEveryLineOnce(textsOf(r), SEC);
  });

  it('collapsed twice: the segment is halved (4 requests for it) and each half is clean', async () => {
    const rec = recording(SEC);
    const { llm, calls } = fakeGateway(rec.sizes, (clip) => (clip.start < 100 && clip.len > 250 ? collapsedReply(clip) : undefined));
    const { result: r } = await run(rec, llm);
    expect(r.status).toBe('done');
    if (r.status !== 'done') return;
    const forSeg0 = calls.filter((c) => c.start < 280);
    expect(forSeg0).toHaveLength(4); // full, full again, half, half
    expect(r.job.plan.items).toHaveLength(4);
    expect(r.job.segments[0].splitFrom?.reason).toBe('quality');
    expect(r.warnings).toBeUndefined();
    expectEveryLineOnce(textsOf(r), SEC);
  });

  it('once the extra-audio budget is spent later flagged segments are accepted with a gap and a warning', async () => {
    const rec = recording(SEC);
    const { llm } = fakeGateway(rec.sizes, (clip) => (clip.len > 250 ? collapsedReply(clip) : undefined));
    const { result: r } = await run(rec, llm);
    expect(r.status).toBe('done');
    if (r.status !== 'done') return;
    expect(r.warnings?.length).toBeGreaterThan(0);
    for (const w of r.warnings!) expect(w.flags).toContain('collapsed');
    const gap = r.transcript.gaps.find((g) => g.reason.includes('전사 형식이 깨져'));
    expect(gap).toBeTruthy();
    const flagged = r.job.segments.filter((s) => s.result?.quality?.flags.length);
    expect(flagged.length).toBe(r.warnings!.length);
    expect(r.job.segments.every((s) => s.status === 'done')).toBe(true);
  });

  it('a timeout halves the segment right away, without a plain retry', async () => {
    const rec = recording(SEC);
    const { llm, calls } = fakeGateway(rec.sizes, (clip) => (clip.start < 100 && clip.len > 250 ? new GatewayError('timeout') : undefined));
    const { result: r } = await run(rec, llm);
    expect(r.status).toBe('done');
    if (r.status !== 'done') return;
    const forSeg0 = calls.filter((c) => c.start < 280);
    expect(forSeg0).toHaveLength(3); // the timed-out request, then two halves
    expect(r.job.segments[0].splitFrom?.reason).toBe('timeout');
    expectEveryLineOnce(textsOf(r), SEC);
  });

  it('a prose reply is retried once; unchanged behaviour for fatal errors', async () => {
    const rec = recording(SEC);
    const { llm, calls } = fakeGateway(rec.sizes, (_c, n) => (n === 1 ? { text: '죄송합니다. 이 오디오는 처리할 수 없습니다.' } : undefined));
    const { result: r } = await run(rec, llm);
    expect(r.status).toBe('done');
    expect(calls).toHaveLength(4);

    const rec2 = recording(SEC);
    const g2 = fakeGateway(rec2.sizes, (_c, n) => (n === 2 ? new GatewayError('budget', { status: 402 }) : undefined));
    const { result: r2 } = await run(rec2, g2.llm);
    expect(r2.status).toBe('partial');
    if (r2.status !== 'partial') return;
    expect(r2.failed).toHaveLength(1);
    expect(r2.job.plan.items).toHaveLength(3);
    expect(g2.calls).toHaveLength(3);
  });

  it('a reply cut by the token limit before any text is retried like an unusable reply', async () => {
    const rec = recording(SEC);
    const { llm, calls } = fakeGateway(rec.sizes, (_c, n) => (n === 1 ? new GatewayError('invalid_response', { detail: 'length', retryable: false }) : undefined));
    const { result: r } = await run(rec, llm);
    expect(r.status).toBe('done');
    expect(calls).toHaveLength(4); // the failed request, the retry of seg0, seg1 and seg2
  });

  it('a heavy collapse in one part keeps every other segment stored; a resume re-requests only the failed pieces', async () => {
    const rec = recording(SEC);
    const io = new FakeIO();
    const prose = (clip: Clip): ChatResult | undefined => (clip.start >= 290 && clip.start < 590 ? { text: '죄송합니다. 처리할 수 없습니다.' } : undefined);
    const a = fakeGateway(rec.sizes, prose);
    const { result: r1 } = await run(rec, a.llm, io);
    expect(r1.status).toBe('partial');
    if (r1.status !== 'partial') return;
    // the segments before and after the bad part were still transcribed and stored
    const done = r1.job.segments.filter((s) => s.status === 'done');
    const notDone = r1.job.segments.filter((s) => s.status !== 'done');
    expect(done.length).toBeGreaterThanOrEqual(2);
    expect(done.some((s) => r1.job.plan.items[s.index].startSec === 0)).toBe(true);
    expect(done.some((s) => r1.job.plan.items[s.index].endSec > 590)).toBe(true);
    expect(done.every((s) => s.result !== undefined)).toBe(true);
    expect(r1.failed.map((f) => f.index).sort()).toEqual(notDone.map((s) => s.index).sort());
    // the reason is clear and carries no fragment of the reply
    for (const f of r1.failed) {
      expect(f.error).toContain('전사 응답 형식 오류');
      expect(f.error).not.toContain('죄송합니다');
    }
    // resume: only the failed pieces are requested again
    const b = fakeGateway(rec.sizes);
    const { result: r2 } = await run(rec, b.llm, io);
    expect(r2.status).toBe('done');
    expect(b.calls).toHaveLength(r1.failed.length);
    if (r2.status !== 'done') return;
    expectEveryLineOnce(textsOf(r2), SEC);
  });

  it('a prose reply twice fails the segment after a halving attempt', async () => {
    const rec = recording(SEC);
    const { llm } = fakeGateway(rec.sizes, (clip) => (clip.start < 100 ? { text: '죄송합니다. 처리할 수 없습니다.' } : undefined));
    const { result: r } = await run(rec, llm);
    // seg0 refused in full twice, then halves are refused as well: halves (depth 1) are not halved again for quality
    expect(r.status).toBe('partial');
    if (r.status !== 'partial') return;
    expect(r.failed.length).toBeGreaterThan(0);
    expect(r.failed.every((f) => f.error.includes('전사 응답 형식 오류'))).toBe(true);
  });
});
