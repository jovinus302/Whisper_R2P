import { describe, expect, it } from 'vitest';
import { createLlmClient, GatewayError } from '../../src/gateway';
import type { ChatRequest, HttpRequest, HttpResponse } from '../../src/types';

type Step = HttpResponse | Error;
const ok = (content: string, finish?: string): HttpResponse => ({
  status: 200,
  headers: {},
  text: JSON.stringify({ choices: [{ message: { content }, ...(finish ? { finish_reason: finish } : {}) }] }),
});
function fakeHttp(steps: Step[]) {
  const calls: HttpRequest[] = [];
  const http = async (req: HttpRequest) => {
    calls.push(req);
    const s = steps[Math.min(calls.length - 1, steps.length - 1)];
    if (s instanceof Error) throw s;
    return s;
  };
  return { http, calls };
}
const cfg = { baseUrl: 'https://gw.example.test', apiKey: 'sk-test-secret-key' };
const opts = () => ({ sleep: async () => {}, random: () => 0.5 });
const req = (extra: Partial<ChatRequest> = {}): ChatRequest => ({ model: 'm', messages: [{ role: 'user', content: 'hi' }], ...extra });

describe('finish reason, empty replies and per-request attempts', () => {
  it('reads finish_reason of the first choice', async () => {
    const { http } = fakeHttp([ok('text', 'stop')]);
    expect((await createLlmClient(http, cfg, opts()).chat(req())).finishReason).toBe('stop');
    const b = fakeHttp([ok('cut off', 'length')]);
    const r = await createLlmClient(b.http, cfg, opts()).chat(req());
    expect(r).toMatchObject({ text: 'cut off', finishReason: 'length' });
    const c = fakeHttp([ok('no reason')]);
    expect((await createLlmClient(c.http, cfg, opts()).chat(req())).finishReason).toBeUndefined();
  });

  it('an empty reply cut by length is a non-retryable truncation for allowEmpty callers only', async () => {
    const a = fakeHttp([ok('', 'length')]);
    const e = await createLlmClient(a.http, cfg, opts()).chat(req({ allowEmpty: true })).catch((x) => x);
    expect(e).toBeInstanceOf(GatewayError);
    expect(e.kind).toBe('invalid_response');
    expect(e.detail).toBe('length');
    expect(e.retryable).toBe(false);
    expect(a.calls).toHaveLength(1);
    // other callers keep the retried "empty completion"
    const b = fakeHttp([ok('', 'length')]);
    const e2 = await createLlmClient(b.http, cfg, opts()).chat(req()).catch((x) => x);
    expect(e2.detail).toBe('empty completion');
    expect(e2.retryable).toBe(true);
    expect(b.calls).toHaveLength(3);
  });

  it('allowEmpty turns an empty reply with a normal finish into empty text, otherwise it stays a retried error', async () => {
    const a = fakeHttp([ok('', 'stop')]);
    expect(await createLlmClient(a.http, cfg, opts()).chat(req({ allowEmpty: true }))).toEqual({ text: '', finishReason: 'stop' });
    expect(a.calls).toHaveLength(1);
    const b = fakeHttp([ok('')]);
    expect((await createLlmClient(b.http, cfg, opts()).chat(req({ allowEmpty: true }))).text).toBe('');
    const c = fakeHttp([ok('')]);
    await expect(createLlmClient(c.http, cfg, opts()).chat(req())).rejects.toMatchObject({ kind: 'invalid_response' });
    expect(c.calls).toHaveLength(3);
    // an empty reply with another finish reason (e.g. a content filter) is not silence
    const d = fakeHttp([ok('', 'content_filter')]);
    await expect(createLlmClient(d.http, cfg, opts()).chat(req({ allowEmpty: true }))).rejects.toMatchObject({ kind: 'invalid_response' });
    expect(d.calls).toHaveLength(3);
  });

  it('maxTimeoutAttempts caps only timeouts; 429/5xx/network keep three attempts', async () => {
    const timeout = new Error('요청 시간 초과 (300초): host');
    const a = fakeHttp([timeout]);
    await expect(createLlmClient(a.http, cfg, opts()).chat(req({ maxTimeoutAttempts: 2 }))).rejects.toMatchObject({ kind: 'timeout' });
    expect(a.calls).toHaveLength(2);
    const b = fakeHttp([timeout]);
    await expect(createLlmClient(b.http, cfg, opts()).chat(req({ maxTimeoutAttempts: 10 }))).rejects.toMatchObject({ kind: 'timeout' });
    expect(b.calls).toHaveLength(3);
    const c = fakeHttp([timeout, ok('fine')]);
    expect((await createLlmClient(c.http, cfg, opts()).chat(req({ maxTimeoutAttempts: 1 })).catch((x) => x)).kind).toBe('timeout');
    expect(c.calls).toHaveLength(1);
    // a 429 then a 503 then success still goes through with the cap set
    const rate: HttpResponse = { status: 429, headers: {}, text: '{}' };
    const srv: HttpResponse = { status: 503, headers: {}, text: '{}' };
    const d = fakeHttp([rate, srv, ok('fine')]);
    expect((await createLlmClient(d.http, cfg, opts()).chat(req({ maxTimeoutAttempts: 2 }))).text).toBe('fine');
    expect(d.calls).toHaveLength(3);
    // a network failure is retried up to three attempts too
    const e = fakeHttp([new Error('ECONNRESET')]);
    await expect(createLlmClient(e.http, cfg, opts()).chat(req({ maxTimeoutAttempts: 1 }))).rejects.toMatchObject({ kind: 'network' });
    expect(e.calls).toHaveLength(3);
  });

  it('rounds a fractional timeout before it reaches the HttpClient', async () => {
    const { http, calls } = fakeHttp([ok('x', 'stop')]);
    await createLlmClient(http, cfg, opts()).chat(req({ timeoutMs: 240004.27 }));
    expect(Number.isInteger(calls[0].timeoutMs)).toBe(true);
  });

  it('a TypeError/RangeError of our own is not reported as a network failure; a fetch failure still is', async () => {
    const own = fakeHttp([new TypeError('The "delay" argument must be of type number')]);
    const e1 = await createLlmClient(own.http, cfg, opts()).chat(req()).catch((x) => x);
    expect(e1).toBeInstanceOf(TypeError);
    expect(own.calls).toHaveLength(1);
    const range = await createLlmClient(fakeHttp([new RangeError('out of range')]).http, cfg, opts()).chat(req()).catch((x) => x);
    expect(range).toBeInstanceOf(RangeError);
    const net = await createLlmClient(fakeHttp([new TypeError('fetch failed')]).http, cfg, opts()).chat(req()).catch((x) => x);
    expect(net).toBeInstanceOf(GatewayError);
    expect(net.kind).toBe('network');
  });

  it('sends max_tokens when set', async () => {
    const { http, calls } = fakeHttp([ok('x', 'stop')]);
    await createLlmClient(http, cfg, opts()).chat(req({ maxTokens: 1234 }));
    expect(JSON.parse(calls[0].body as string).max_tokens).toBe(1234);
    const b = fakeHttp([ok('x')]);
    await createLlmClient(b.http, cfg, opts()).chat(req());
    expect('max_tokens' in JSON.parse(b.calls[0].body as string)).toBe(false);
  });

  it('keeps the detail of the server error on GatewayError', () => {
    expect(new GatewayError('bad_request', { status: 400, detail: 'audio too long' }).detail).toBe('audio too long');
    expect(new GatewayError('timeout').detail).toBeUndefined();
  });
});
