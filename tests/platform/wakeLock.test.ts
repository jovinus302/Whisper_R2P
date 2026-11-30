import { afterEach, describe, expect, it, vi } from 'vitest';
import { acquireWakeLock } from '../../src/platform/wakeLock';

function setup(opts: { reject?: boolean; noApi?: boolean } = {}) {
  const sentinels: { released: boolean; release: () => Promise<void> }[] = [];
  const listeners = new Set<() => void>();
  const doc = {
    visibilityState: 'visible',
    addEventListener: (_: string, l: () => void) => listeners.add(l),
    removeEventListener: (_: string, l: () => void) => listeners.delete(l),
  };
  const request = vi.fn(async () => {
    if (opts.reject) throw new Error('denied');
    const s = { released: false, release: async () => void (s.released = true) };
    sentinels.push(s);
    return s;
  });
  vi.stubGlobal('navigator', opts.noApi ? {} : { wakeLock: { request } });
  vi.stubGlobal('document', doc);
  const fire = (state: string) => {
    doc.visibilityState = state;
    for (const l of [...listeners]) l();
  };
  return { sentinels, listeners, request, fire };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('acquireWakeLock', () => {
  it('requests, re-requests when visible again, releases and detaches', async () => {
    const t = setup();
    const h = await acquireWakeLock();
    expect(h).not.toBeNull();
    expect(t.request).toHaveBeenCalledTimes(1);
    t.fire('hidden');
    expect(t.request).toHaveBeenCalledTimes(1);
    t.fire('visible');
    await Promise.resolve();
    expect(t.request).toHaveBeenCalledTimes(2);
    await h!.release();
    expect(t.sentinels[1].released).toBe(true);
    expect(t.listeners.size).toBe(0);
    t.fire('visible');
    expect(t.request).toHaveBeenCalledTimes(2);
  });

  it('is silent when unsupported or denied', async () => {
    setup({ noApi: true });
    expect(await acquireWakeLock()).toBeNull();
    vi.unstubAllGlobals();
    setup({ reject: true });
    const h = await acquireWakeLock();
    await expect(h!.release()).resolves.toBeUndefined();
  });
});
