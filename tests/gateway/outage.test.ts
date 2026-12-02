import { describe, expect, it } from 'vitest';
import { createLlmClient, GatewayError } from '../../src/gateway';
import { classifyHttpError } from '../../src/gateway/errors';
import { isTransientError, OutageController, outageDelayMs } from '../../src/gateway/outage';
import type { VisibilitySource } from '../../src/gateway/visibility';
import type { HttpRequest, HttpResponse } from '../../src/types';
import { FakeClock, settle } from './outageHelpers';

const cfg = { baseUrl: 'https://gw.example.test', apiKey: 'sk-test' };
const okRes: HttpResponse = { status: 200, headers: {}, text: JSON.stringify({ choices: [{ message: { content: 'hi' } }] }) };
const res503: HttpResponse = {
  status: 503,
  headers: {},
  text: JSON.stringify({ error: { code: 'auth_unavailable', message: 'the gateway API key could not be checked; retry shortly' } }),
};
const req = { model: 'm', messages: [{ role: 'user' as const, content: 'x' }] };

describe('transient classification', () => {
  const kindOf = (status: number, body = ''): boolean => isTransientError(classifyHttpError(status, body, 'sk-test'));
  it('5xx and 429 are transient', () => {
    for (const s of [500, 502, 503, 504, 429]) expect(kindOf(s)).toBe(true);
  });
  it('4xx other than 429 is not', () => {
    for (const s of [400, 401, 403, 404, 413, 422]) expect(kindOf(s)).toBe(false);
  });
  it('a budget or model refusal is not, even when it comes with 429/5xx', () => {
    expect(kindOf(429, 'budget exceeded')).toBe(false);
    expect(kindOf(500, 'model_not_allowed')).toBe(false);
  });
  it('network errors are transient; timeouts, bad replies, cancel and plain errors are not', () => {
    expect(isTransientError(new GatewayError('network'))).toBe(true);
    expect(isTransientError(new GatewayError('timeout'))).toBe(false);
    expect(isTransientError(new GatewayError('invalid_response', { retryable: true }))).toBe(false);
    expect(isTransientError(new GatewayError('bad_request'))).toBe(false);
    expect(isTransientError(new Error('aborted'))).toBe(false);
    expect(isTransientError(null)).toBe(false);
  });
});

describe('outage schedule', () => {
  it('30 s, 1 min, 2 min, 5 min, then 5 min every time', () => {
    expect([1, 2, 3, 4, 5, 6, 20].map((n) => outageDelayMs(n))).toEqual([30_000, 60_000, 120_000, 300_000, 300_000, 300_000, 300_000]);
  });
  it('Retry-After raises the wait but never shortens it, and is capped at 30 minutes', () => {
    expect(outageDelayMs(1, 90_000)).toBe(90_000);
    expect(outageDelayMs(4, 10_000)).toBe(300_000);
    expect(outageDelayMs(1, 10 * 3600_000)).toBe(30 * 60_000);
    expect(outageDelayMs(1, Number.NaN)).toBe(30_000);
  });
});

interface Rig {
  clock: FakeClock;
  ctrl: OutageController;
  posts: HttpRequest[];
  probes: HttpRequest[];
  states: unknown[];
  /** Answers for POST and GET (/v1/models) calls; a function so tests flip the server state. */
  post: { fn: (n: number) => HttpResponse | Error };
  get: { fn: (n: number) => HttpResponse | Error };
  client: ReturnType<typeof createLlmClient>;
  cancelled: { v: boolean };
}

function rig(opts: { totalMs?: number; visibility?: VisibilitySource; maxAttempts?: number; active?: boolean } = {}): Rig {
  const clock = new FakeClock();
  const cancelled = { v: false };
  const ctrl = new OutageController({
    clock,
    totalMs: () => opts.totalMs ?? 60 * 60_000,
    visibility: opts.visibility,
    isCancelled: () => cancelled.v,
  });
  if (opts.active !== false) ctrl.beginRun();
  const posts: HttpRequest[] = [];
  const probes: HttpRequest[] = [];
  const post = { fn: (_n: number): HttpResponse | Error => res503 };
  const get = { fn: (_n: number): HttpResponse | Error => res503 };
  const states: unknown[] = [];
  ctrl.subscribe((s) => states.push(s));
  const http = async (r: HttpRequest): Promise<HttpResponse> => {
    const isGet = r.method === 'GET';
    (isGet ? probes : posts).push(r);
    const a = (isGet ? get : post).fn((isGet ? probes : posts).length);
    if (a instanceof Error) throw a;
    return a;
  };
  const client = createLlmClient(http, cfg, {
    sleep: async () => undefined,
    maxAttempts: opts.maxAttempts ?? 2,
    outage: ctrl,
    isCancelled: () => cancelled.v,
  });
  return { clock, ctrl, posts, probes, states, post, get, client, cancelled };
}

const rejection = (p: Promise<unknown>): Promise<unknown> => p.then(() => undefined, (e) => e);

describe('waiting out an unavailable server', () => {
  it('does not fail after the quick retries: waits 30 s, probes, and sends again once the probe is 2xx', async () => {
    const r = rig();
    let result: unknown;
    const p = r.client.chat(req).then((x) => (result = x));
    await settle();
    expect(r.posts).toHaveLength(2); // the quick attempts
    expect(r.ctrl.state).toMatchObject({ kind: 'server', status: 503, attempt: 1, probing: false });
    expect(r.ctrl.state!.nextAt - r.clock.now()).toBe(30_000);
    expect(r.probes).toHaveLength(0);

    r.get.fn = () => okRes;
    r.post.fn = () => okRes;
    await r.clock.advance(29_999);
    expect(r.probes).toHaveLength(0);
    await r.clock.advance(1);
    await p;
    expect(r.probes).toHaveLength(1);
    expect(r.probes[0].url).toBe('https://gw.example.test/v1/models');
    expect(result).toMatchObject({ text: 'hi' });
    expect(r.posts).toHaveLength(3);
    expect(r.ctrl.state).toBeNull();
    expect(r.ctrl.inEpisode).toBe(false); // success ended the outage
  });

  it('sends no large body while the probe fails, and follows the 30 s / 1 min / 2 min / 5 min / 5 min schedule', async () => {
    const r = rig();
    const big = { model: 'm', messages: [{ role: 'user' as const, content: 'x'.repeat(1_300_000) }] };
    const p = r.client.chat(big);
    await settle();
    const postsAtStart = r.posts.length;
    expect(postsAtStart).toBe(2);
    const waits: number[] = [];
    const attempts: number[] = [];
    for (let i = 0; i < 6; i++) {
      const s = r.ctrl.state!;
      attempts.push(s.attempt);
      waits.push(s.nextAt - r.clock.now());
      await r.clock.advance(waits[i]);
      expect(r.probes).toHaveLength(i + 1); // one cheap probe per round
      expect(r.posts).toHaveLength(postsAtStart); // still no upload
    }
    expect(waits).toEqual([30_000, 60_000, 120_000, 300_000, 300_000, 300_000]);
    expect(attempts).toEqual([1, 2, 3, 4, 5, 6]);
    expect(r.probes.every((x) => x.body === undefined && x.method === 'GET')).toBe(true);

    r.get.fn = () => okRes;
    r.post.fn = () => okRes;
    await r.clock.advance(300_000);
    await expect(p).resolves.toMatchObject({ text: 'hi' });
    expect(r.posts).toHaveLength(postsAtStart + 1);
  });

  it('a network error is waited out too, and a failing probe (no answer) keeps it waiting', async () => {
    const r = rig();
    r.post.fn = () => new TypeError('Failed to fetch');
    r.get.fn = () => new TypeError('Failed to fetch');
    const p = r.client.chat(req);
    await settle();
    expect(r.ctrl.state).toMatchObject({ kind: 'network', attempt: 1 });
    await r.clock.advance(30_000);
    expect(r.ctrl.state).toMatchObject({ kind: 'network', attempt: 2 });
    r.get.fn = () => okRes;
    r.post.fn = () => okRes;
    await r.clock.advance(60_000);
    await expect(p).resolves.toMatchObject({ text: 'hi' });
  });

  it('waits for a 429 and honours Retry-After when it is longer than the schedule', async () => {
    const r = rig();
    r.post.fn = () => ({ status: 429, headers: { 'retry-after': '90' }, text: '{}' });
    const p = r.client.chat(req);
    await settle();
    expect(r.ctrl.state).toMatchObject({ kind: 'rate_limited', status: 429 });
    expect(r.ctrl.state!.nextAt - r.clock.now()).toBe(90_000);
    r.get.fn = () => okRes;
    r.post.fn = () => okRes;
    await r.clock.advance(89_000);
    expect(r.probes).toHaveLength(0);
    await r.clock.advance(1_000);
    await expect(p).resolves.toMatchObject({ text: 'hi' });
  });

  it('401, 403, 413 and other 4xx are not waited for', async () => {
    for (const status of [401, 403, 413, 400]) {
      const r = rig();
      r.post.fn = () => ({ status, headers: {}, text: '{}' });
      const e = await rejection(r.client.chat(req));
      expect(e).toBeInstanceOf(GatewayError);
      expect(r.ctrl.state).toBeNull();
      expect(r.ctrl.inEpisode).toBe(false);
      expect(r.probes).toHaveLength(0);
    }
  });

  it('a probe that answers with a key problem resumes the real request, which reports it', async () => {
    const r = rig();
    const p = r.client.chat(req);
    const done = rejection(p);
    await settle();
    r.get.fn = () => ({ status: 401, headers: {}, text: '{}' });
    r.post.fn = () => ({ status: 401, headers: {}, text: '{}' });
    await r.clock.advance(30_000);
    expect(await done).toMatchObject({ kind: 'auth' });
  });

  it('is off with 0 minutes and outside a run: the error is thrown after the quick retries', async () => {
    const off = rig({ totalMs: 0 });
    expect(await rejection(off.client.chat(req))).toMatchObject({ kind: 'server', status: 503 });
    expect(off.posts).toHaveLength(2);
    const idle = rig({ active: false });
    expect(await rejection(idle.client.chat(req))).toMatchObject({ kind: 'server' });
    expect(idle.posts).toHaveLength(2);
  });

  it('cancel during a wait ends it at once with the server error and sends nothing more', async () => {
    const r = rig();
    const done = rejection(r.client.chat(req));
    await settle();
    expect(r.ctrl.state).not.toBeNull();
    r.cancelled.v = true;
    r.ctrl.cancel();
    expect(await done).toMatchObject({ kind: 'server' });
    expect(r.ctrl.state).toBeNull();
    expect(r.posts).toHaveLength(2);
    expect(r.probes).toHaveLength(0);
    expect(r.ctrl.exhausted).toBe(false); // a cancel is not "ran out of time"
  });

  it('"retry now" skips the rest of the wait but still probes first', async () => {
    const r = rig();
    const p = r.client.chat(req);
    await settle();
    r.get.fn = () => res503;
    r.ctrl.retryNow();
    await settle();
    expect(r.probes).toHaveLength(1); // no time passed
    expect(r.posts).toHaveLength(2);
    expect(r.ctrl.state).toMatchObject({ attempt: 2 }); // probe failed: back to waiting
    r.get.fn = () => okRes;
    r.post.fn = () => okRes;
    r.ctrl.retryNow();
    await expect(p).resolves.toMatchObject({ text: 'hi' });
    expect(r.probes).toHaveLength(2);
  });

  it('gives up when the total time is used up, and later failures in the run are final at once', async () => {
    const r = rig({ totalMs: 120_000 });
    const done = rejection(r.client.chat(req));
    await settle();
    await r.clock.advance(30_000); // wait 1, probe fails
    await r.clock.advance(60_000); // wait 2, probe fails
    await r.clock.advance(30_000); // last wait is cut to the time that is left
    expect(await done).toMatchObject({ kind: 'server', status: 503 });
    expect(r.ctrl.exhausted).toBe(true);
    expect(r.ctrl.state).toBeNull();
    expect(r.probes).toHaveLength(3);
    const postsBefore = r.posts.length;
    expect(await rejection(r.client.chat(req))).toMatchObject({ kind: 'server' });
    expect(r.posts.length - postsBefore).toBe(1); // a single attempt, no waiting
    // a new run starts fresh
    r.ctrl.endRun();
    r.ctrl.beginRun();
    expect(r.ctrl.exhausted).toBe(false);
  });

  it('after the server is back, a failure of the real request waits again with the schedule continuing', async () => {
    const r = rig();
    const p = r.client.chat(req);
    await settle();
    r.get.fn = () => okRes; // the probe passes but the chat endpoint is still down
    await r.clock.advance(30_000);
    expect(r.posts).toHaveLength(4); // two more (short) attempts
    expect(r.ctrl.state).toMatchObject({ attempt: 2 });
    expect(r.ctrl.state!.nextAt - r.clock.now()).toBe(60_000);
    r.post.fn = () => okRes;
    await r.clock.advance(60_000);
    await expect(p).resolves.toMatchObject({ text: 'hi' });
    // the next outage starts from 30 s again
    r.post.fn = () => res503;
    r.get.fn = () => res503;
    const q = rejection(r.client.chat(req));
    await settle();
    expect(r.ctrl.state).toMatchObject({ attempt: 1 });
    r.ctrl.cancel();
    r.cancelled.v = true;
    await q;
  });

  it('a retry that comes due while the app is in the background happens when it is visible again', async () => {
    let visible = true;
    const waiters: (() => void)[] = [];
    const vis: VisibilitySource = {
      isVisible: () => visible,
      hiddenCount: () => 0,
      waitVisible: () => (visible ? Promise.resolve() : new Promise<void>((res) => waiters.push(res))),
    };
    const r = rig({ visibility: vis, totalMs: 10 * 60_000 });
    const p = r.client.chat(req);
    await settle();
    visible = false;
    r.get.fn = () => okRes;
    r.post.fn = () => okRes;
    await r.clock.advance(30_000);
    expect(r.probes).toHaveLength(0); // timer fired but the app is hidden
    expect(r.ctrl.state).toMatchObject({ paused: true });
    await r.clock.advance(5 * 60_000); // hidden for 5 minutes
    expect(r.probes).toHaveLength(0);
    visible = true;
    waiters.splice(0).forEach((w) => w());
    await expect(p).resolves.toMatchObject({ text: 'hi' });
    expect(r.probes).toHaveLength(1);
    expect(r.ctrl.exhausted).toBe(false);
  });

  it('time spent hidden is not counted against the total', async () => {
    let visible = true;
    const waiters: (() => void)[] = [];
    const vis: VisibilitySource = {
      isVisible: () => visible,
      hiddenCount: () => 0,
      waitVisible: () => (visible ? Promise.resolve() : new Promise<void>((res) => waiters.push(res))),
    };
    const r = rig({ visibility: vis, totalMs: 2 * 60_000 });
    const done = rejection(r.client.chat(req));
    await settle();
    visible = false;
    await r.clock.advance(30_000);
    await r.clock.advance(10 * 60_000); // far beyond the total, but hidden
    expect(r.ctrl.exhausted).toBe(false);
    visible = true;
    waiters.splice(0).forEach((w) => w());
    await settle();
    expect(r.ctrl.exhausted).toBe(false);
    expect(r.ctrl.state).toMatchObject({ attempt: 2 }); // probe failed, still within the total
    r.cancelled.v = true;
    r.ctrl.cancel();
    await done;
  });
});
