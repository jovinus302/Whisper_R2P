import { describe, expect, it } from 'vitest';
import { createLlmClient, GatewayError } from '../../src/gateway';
import type { HttpRequest, HttpResponse } from '../../src/types';
import { partialNext } from '../../src/ui/logic/errors';

const cfg = { baseUrl: 'https://gw.example.test', apiKey: 'sk-test-secret-key' };
const opts = { sleep: async () => {}, random: () => 0.5, maxAttempts: 1 };
const big = 'x'.repeat(2 * 1024 * 1024);
const req = (text: string) => ({ model: 'm', messages: [{ role: 'user' as const, content: text }] });

function http(probe: HttpResponse | Error) {
  const calls: HttpRequest[] = [];
  const fn = async (r: HttpRequest): Promise<HttpResponse> => {
    calls.push(r);
    if (r.method === 'POST') throw new Error('네트워크 오류 (gw.example.test): Request Failed. SocketException Broken pipe');
    if (probe instanceof Error) throw probe;
    return probe;
  };
  return { fn, calls };
}

describe('network failure on a large upload', () => {
  it('keeps the wrapped cause as detail', async () => {
    const h = http(new Error('down'));
    const e = await createLlmClient(h.fn, cfg, opts).chat(req('hi')).catch((x) => x);
    expect(e).toBeInstanceOf(GatewayError);
    expect(e.kind).toBe('network');
    expect(e.detail).toContain('Broken pipe');
    expect(h.calls).toHaveLength(1); // small body: no probe
  });

  it('reports the gateway answer instead of a network error when the probe gets a response', async () => {
    const body = JSON.stringify({ error: { code: 'auth_unavailable', message: 'the gateway API key could not be checked' } });
    const h = http({ status: 503, headers: {}, text: body });
    const e = await createLlmClient(h.fn, cfg, opts).chat(req(big)).catch((x) => x);
    expect(e.kind).toBe('server');
    expect(e.status).toBe(503);
    expect(e.message).toContain('auth_unavailable');
    expect(e.message).not.toContain('sk-test-secret-key');
  });

  it('stays a network error when the probe fails too or the gateway is fine', async () => {
    for (const probe of [new Error('down'), { status: 200, headers: {}, text: '{}' }]) {
      const e = await createLlmClient(http(probe).fn, cfg, opts).chat(req(big)).catch((x) => x);
      expect(e.kind).toBe('network');
    }
  });
});

describe('partialNext', () => {
  it('tells gateway errors apart from network errors', () => {
    expect(partialNext('Gateway server (HTTP 503): auth_unavailable')).toContain('서버');
    expect(partialNext('Gateway auth (HTTP 401)')).toContain('API 키');
    expect(partialNext('Gateway network: x')).toContain('네트워크');
  });
});
