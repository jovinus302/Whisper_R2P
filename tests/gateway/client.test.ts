import { describe, expect, it } from 'vitest';
import { bytesToBase64, createLlmClient, GatewayError, listModels, normalizeBaseUrl } from '../../src/gateway';
import type { HttpRequest, HttpResponse } from '../../src/types';

type Step = HttpResponse | Error;
const KEY = 'sk-test-secret-key';
const ok = (body: unknown): HttpResponse => ({ status: 200, headers: {}, text: JSON.stringify(body) });
const completion = (content: string, usage?: object) => ok({ choices: [{ message: { content } }], usage });
const err = (status: number, body: unknown, headers: Record<string, string> = {}): HttpResponse => ({
  status,
  headers,
  text: typeof body === 'string' ? body : JSON.stringify(body),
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
const sleeps: number[] = [];
const opts = () => {
  sleeps.length = 0;
  return { sleep: async (ms: number) => void sleeps.push(ms), random: () => 0.5 };
};
const cfg = { baseUrl: 'https://gw.example.test', apiKey: KEY };

async function failure(p: Promise<unknown>): Promise<GatewayError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(GatewayError);
    return e as GatewayError;
  }
  throw new Error('expected failure');
}

describe('bytesToBase64', () => {
  it('matches Buffer for every remainder class and empty input', () => {
    for (const n of [0, 1, 2, 3, 4, 5, 6, 7, 24575, 24576, 24577, 24578]) {
      const b = new Uint8Array(n).map((_, i) => (i * 37 + 11) & 255);
      expect(bytesToBase64(b)).toBe(Buffer.from(b).toString('base64'));
    }
  });
  it('handles ~15 MB', () => {
    const b = new Uint8Array(15_000_001).map((_, i) => (i * 131) & 255);
    expect(bytesToBase64(b)).toBe(Buffer.from(b).toString('base64'));
  });
});

describe('normalizeBaseUrl', () => {
  it.each([
    ['https://h.test', 'https://h.test'],
    ['https://h.test/', 'https://h.test'],
    ['https://h.test/v1', 'https://h.test'],
    ['https://h.test/v1/', 'https://h.test'],
    ['  https://h.test/api/v1//', 'https://h.test/api'],
  ])('%s', (i, o) => expect(normalizeBaseUrl(i)).toBe(o));
});

describe('request mapping', () => {
  it('maps text and audio parts, auth header, url and usage', async () => {
    const { http, calls } = fakeHttp([completion('hello', { prompt_tokens: 12, completion_tokens: 3 })]);
    const llm = createLlmClient(http, { baseUrl: 'https://gw.example.test/v1/', apiKey: KEY }, opts());
    const audio = new Uint8Array([1, 2, 3, 4, 5]); // odd length
    const r = await llm.chat({
      model: 'm1',
      temperature: 0.2,
      maxTokens: 99,
      timeoutMs: 1234,
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'audio', bytes: audio, format: 'mp3' }] },
      ],
    });
    expect(r).toEqual({ text: 'hello', usage: { promptTokens: 12, completionTokens: 3 } });
    expect(calls).toHaveLength(1);
    const c = calls[0];
    expect(c.url).toBe('https://gw.example.test/v1/chat/completions');
    expect(c.method).toBe('POST');
    expect(c.headers?.Authorization).toBe(`Bearer ${KEY}`);
    expect(c.timeoutMs).toBe(1234);
    const body = JSON.parse(c.body as string);
    expect(body.model).toBe('m1');
    expect(body.temperature).toBe(0.2);
    expect(body.max_tokens).toBe(99);
    expect(body.response_format).toBeUndefined();
    expect(body.messages[0]).toEqual({ role: 'system', content: 'sys' });
    expect(body.messages[1].content[0]).toEqual({ type: 'text', text: 'hi' });
    expect(body.messages[1].content[1]).toEqual({ type: 'input_audio', input_audio: { data: 'AQIDBAU=', format: 'mp3' } });
  });

  it('works without usage and with array content', async () => {
    const { http } = fakeHttp([ok({ choices: [{ message: { content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] } }] })]);
    const r = await createLlmClient(http, cfg, opts()).chat({ model: 'm', messages: [{ role: 'user', content: 'x' }] });
    expect(r.text).toBe('ab');
    expect(r.usage).toBeUndefined();
  });
});

describe('json schema', () => {
  const jsonSchema = {
    name: 'out',
    schema: { type: 'object', properties: { n: { type: 'integer' } }, required: ['n'] },
  };
  it('sends strict json_schema and fills json', async () => {
    const { http, calls } = fakeHttp([completion('{"n": 3}')]);
    const r = await createLlmClient(http, cfg, opts()).chat({ model: 'm', messages: [{ role: 'user', content: 'x' }], jsonSchema });
    expect(r.json).toEqual({ n: 3 });
    const body = JSON.parse(calls[0].body as string);
    expect(body.response_format).toEqual({ type: 'json_schema', json_schema: { name: 'out', schema: jsonSchema.schema, strict: true } });
  });

  it('falls back to json_object on 400 and remembers it per model', async () => {
    const { http, calls } = fakeHttp([err(400, { error: { message: 'response_format json_schema is not supported' } }), completion('```json\n{"n": 4}\n```'), completion('{"n": 5}')]);
    const llm = createLlmClient(http, cfg, opts());
    const r = await llm.chat({ model: 'm', messages: [{ role: 'user', content: 'x' }], jsonSchema });
    expect(r.json).toEqual({ n: 4 });
    expect(calls).toHaveLength(2);
    const second = JSON.parse(calls[1].body as string);
    expect(second.response_format).toEqual({ type: 'json_object' });
    expect(second.messages[0].role).toBe('system');
    expect(second.messages[0].content).toContain('"required":["n"]');
    const r2 = await llm.chat({ model: 'm', messages: [{ role: 'user', content: 'x' }], jsonSchema });
    expect(r2.json).toEqual({ n: 5 });
    expect(calls).toHaveLength(3);
    expect(JSON.parse(calls[2].body as string).response_format).toEqual({ type: 'json_object' });
  });

  it('rejects replies that are not JSON or violate the schema', async () => {
    const llm = (t: string) => createLlmClient(fakeHttp([completion(t)]).http, cfg, opts()).chat({ model: 'm', messages: [], jsonSchema });
    expect((await failure(llm('not json at all'))).kind).toBe('invalid_response');
    expect((await failure(llm('{"n": "x"}'))).kind).toBe('invalid_response');
    expect((await failure(llm('{}'))).kind).toBe('invalid_response');
  });
});

describe('retries', () => {
  const req = { model: 'm', messages: [{ role: 'user' as const, content: 'x' }] };

  it('429 then success: 2 calls, one backoff sleep with jitter', async () => {
    const { http, calls } = fakeHttp([err(429, { error: { message: 'slow down' } }), completion('fine')]);
    const o = opts();
    const r = await createLlmClient(http, cfg, o).chat(req);
    expect(r.text).toBe('fine');
    expect(calls).toHaveLength(2);
    expect(sleeps).toEqual([750]); // base 1000 * (0.5 + 0.5 * 0.5)
  });

  it('500 x3 gives server error after exactly 3 attempts with growing backoff', async () => {
    const { http, calls } = fakeHttp([err(500, 'boom')]);
    const e = await failure(createLlmClient(http, cfg, opts()).chat(req));
    expect(e.kind).toBe('server');
    expect(e.status).toBe(500);
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([750, 1500]);
  });

  it('honors Retry-After when longer than the backoff', async () => {
    const { http } = fakeHttp([err(429, {}, { 'retry-after': '5' }), completion('ok')]);
    await createLlmClient(http, cfg, opts()).chat(req);
    expect(sleeps).toEqual([5000]);
  });

  it('an empty completion (HTTP 200) is retried, then reported as invalid_response', async () => {
    const empty = ok({ choices: [{ message: { content: '' } }] });
    const a = fakeHttp([empty, completion('ok')]);
    expect((await createLlmClient(a.http, cfg, opts()).chat(req)).text).toBe('ok');
    expect(a.calls).toHaveLength(2);
    const b = fakeHttp([empty]);
    expect((await failure(createLlmClient(b.http, cfg, opts()).chat(req))).kind).toBe('invalid_response');
    expect(b.calls).toHaveLength(3);
  });

  it('timeouts and network errors are retried', async () => {
    const { http, calls } = fakeHttp([new Error('요청 시간 초과 (300초): host'), new Error('ECONNRESET'), completion('ok')]);
    expect((await createLlmClient(http, cfg, opts()).chat(req)).text).toBe('ok');
    expect(calls).toHaveLength(3);

    const t = await failure(createLlmClient(fakeHttp([new Error('요청 시간 초과 (1초): x')]).http, cfg, opts()).chat(req));
    expect(t.kind).toBe('timeout');
    const n = await failure(createLlmClient(fakeHttp([new Error('net::ERR_FAILED')]).http, cfg, opts()).chat(req));
    expect(n.kind).toBe('network');
  });

  it.each([400, 401, 403, 413])('no retry on %i', async (status) => {
    const { http, calls } = fakeHttp([err(status, { error: { message: 'x' } })]);
    await failure(createLlmClient(http, cfg, opts()).chat(req));
    expect(calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });
});

describe('error classification', () => {
  const req = { model: 'm', messages: [{ role: 'user' as const, content: 'x' }] };
  const run = (res: HttpResponse) => failure(createLlmClient(fakeHttp([res]).http, cfg, opts()).chat(req));

  it('401 -> auth', async () => {
    const e = await run(err(401, { error: { message: 'invalid api key' } }));
    expect(e.kind).toBe('auth');
    expect(e.status).toBe(401);
    expect(e.userMessage).toMatch(/API 키/);
  });
  it('403 pricing_unavailable and model_not_allowed -> model_not_allowed', async () => {
    expect((await run(err(403, { error: { code: 'pricing_unavailable', message: 'no pricing' } }))).kind).toBe('model_not_allowed');
    expect((await run(err(403, { error: { type: 'model_not_allowed', message: 'key not allowed to access model' } }))).kind).toBe('model_not_allowed');
  });
  it('plain 403 -> auth', async () => expect((await run(err(403, { error: { message: 'forbidden' } }))).kind).toBe('auth'));
  it('413 -> too_large', async () => expect((await run(err(413, { error: { code: 'request_too_large' } }))).kind).toBe('too_large'));
  it('budget exceeded is not retried', async () => {
    const { http, calls } = fakeHttp([err(400, { error: { message: 'ExceededBudget: Budget has been exceeded' } })]);
    const e = await failure(createLlmClient(http, cfg, opts()).chat(req));
    expect(e.kind).toBe('budget');
    expect(calls).toHaveLength(1);
  });
  it('429 x3 -> rate_limited', async () => expect((await run(err(429, {}))).kind).toBe('rate_limited'));
  it('400 other -> bad_request', async () => expect((await run(err(400, 'nope'))).kind).toBe('bad_request'));
  it('invalid JSON body / empty completion -> invalid_response', async () => {
    expect((await run({ status: 200, headers: {}, text: '<html>oops</html>' })).kind).toBe('invalid_response');
    expect((await run(ok({ choices: [] }))).kind).toBe('invalid_response');
  });
  it('every kind has a Korean userMessage and no secrets in message', async () => {
    const e = await run(err(500, `internal error for ${KEY}`));
    expect(e.message).not.toContain(KEY);
    expect(e.userMessage).toMatch(/[가-힣]/);
    expect(JSON.stringify(e)).not.toContain(KEY);
  });
  it('never leaks the request body', async () => {
    const body = { model: 'm', messages: [{ role: 'user' as const, content: 'TOP-SECRET-PROMPT-TEXT' }] };
    const e = await failure(createLlmClient(fakeHttp([err(400, 'bad')]).http, cfg, opts()).chat(body));
    expect(e.message).not.toContain('TOP-SECRET');
  });
});

describe('listModels', () => {
  it('GETs /v1/models and returns sorted unique ids', async () => {
    const { http, calls } = fakeHttp([ok({ data: [{ id: 'b' }, { id: 'a' }, { id: 'b' }, {}] })]);
    expect(await listModels(http, { baseUrl: 'https://gw.example.test/v1', apiKey: KEY }, opts())).toEqual(['a', 'b']);
    expect(calls[0].url).toBe('https://gw.example.test/v1/models');
    expect(calls[0].method).toBe('GET');
    expect(calls[0].headers?.Authorization).toBe(`Bearer ${KEY}`);
  });
  it('classifies failures', async () => {
    expect((await failure(listModels(fakeHttp([err(401, {})]).http, cfg, opts()))).kind).toBe('auth');
    expect((await failure(listModels(fakeHttp([ok({ nope: 1 })]).http, cfg, opts()))).kind).toBe('invalid_response');
  });
});
