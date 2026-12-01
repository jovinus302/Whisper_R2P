import { describe, expect, it } from 'vitest';
import { createLlmClient, GatewayError } from '../../src/gateway';
import type { VisibilitySource } from '../../src/gateway/visibility';
import type { HttpRequest, HttpResponse } from '../../src/types';

const cfg = { baseUrl: 'https://gw.example.test', apiKey: 'sk-test' };
const okRes: HttpResponse = { status: 200, headers: {}, text: JSON.stringify({ choices: [{ message: { content: 'hi' } }] }) };
const req = { model: 'm', messages: [{ role: 'user' as const, content: 'x' }] };

function fakeVisibility(startVisible = true) {
  let visible = startVisible;
  let hidden = startVisible ? 0 : 1;
  const waiters: (() => void)[] = [];
  const src: VisibilitySource = {
    isVisible: () => visible,
    hiddenCount: () => hidden,
    waitVisible: () => (visible ? Promise.resolve() : new Promise<void>((r) => waiters.push(r))),
  };
  return {
    src,
    hide() {
      visible = false;
      hidden++;
    },
    show() {
      visible = true;
      waiters.splice(0).forEach((w) => w());
    },
  };
}

describe('automatic retry after the app was in the background', () => {
  it('waits for visibility after a network failure while hidden, then succeeds', async () => {
    const v = fakeVisibility();
    let calls = 0;
    const waiting: boolean[] = [];
    const http = async (_r: HttpRequest): Promise<HttpResponse> => {
      calls++;
      if (calls === 1) {
        v.hide(); // the app went to the background; the request dies
        throw new Error('Failed to fetch');
      }
      return okRes;
    };
    const sleeps: number[] = [];
    const client = createLlmClient(http, cfg, {
      visibility: v.src,
      sleep: async (ms) => {
        sleeps.push(ms);
        if (ms === 500) await new Promise((r) => setTimeout(r, 1));
      },
      onBackgroundWait: (w) => waiting.push(w),
    });
    const p = client.chat(req);
    setTimeout(() => v.show(), 20);
    await expect(p).resolves.toMatchObject({ text: 'hi' });
    expect(calls).toBe(2);
    expect(waiting[0]).toBe(true);
    expect(waiting[waiting.length - 1]).toBe(false);
  });

  it('is bounded: gives up with the network error after the allowed resume retries', async () => {
    const v = fakeVisibility();
    let calls = 0;
    const http = async (): Promise<HttpResponse> => {
      calls++;
      throw new Error('Failed to fetch');
    };
    const client = createLlmClient(http, cfg, { visibility: v.src, sleep: async () => undefined, maxResumeRetries: 2 });
    await expect(client.chat(req)).rejects.toMatchObject({ kind: 'network' });
    // 3 normal attempts + 2 extra attempts earned by the 2 resume retries
    expect(calls).toBe(5);
  });

  it('can be cancelled while waiting for the page', async () => {
    const v = fakeVisibility();
    let cancelled = false;
    const http = async (): Promise<HttpResponse> => {
      v.hide();
      throw new Error('Failed to fetch');
    };
    const client = createLlmClient(http, cfg, {
      visibility: v.src,
      isCancelled: () => cancelled,
      sleep: async (ms) => {
        if (ms === 500) {
          cancelled = true;
        }
      },
    });
    const e = await client.chat(req).catch((x) => x);
    expect(e).toBeInstanceOf(GatewayError);
    expect((e as GatewayError).kind).toBe('network');
  });

  it('does not resume for non-network errors', async () => {
    const v = fakeVisibility();
    let calls = 0;
    const http = async (): Promise<HttpResponse> => {
      calls++;
      v.hide();
      return { status: 400, headers: {}, text: '{}' };
    };
    const client = createLlmClient(http, cfg, { visibility: v.src, sleep: async () => undefined });
    await expect(client.chat(req)).rejects.toMatchObject({ kind: 'bad_request' });
    expect(calls).toBe(1);
  });
});
