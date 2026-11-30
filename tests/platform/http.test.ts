import { describe, expect, it } from 'vitest';
import { lowerCaseHeaders, networkError, withTimeout } from '../../src/platform/httpHelpers';
import { getSecretStore, loadApiKeys, storeApiKeys } from '../../src/platform/secret';
import { DEFAULT_SETTINGS } from '../../src/types';

describe('lowerCaseHeaders', () => {
  it('lower-cases keys and tolerates undefined', () => {
    expect(lowerCaseHeaders({ 'Content-Type': 'a', 'X-Foo': 'b' })).toEqual({ 'content-type': 'a', 'x-foo': 'b' });
    expect(lowerCaseHeaders(undefined)).toEqual({});
  });
});

describe('withTimeout', () => {
  it('rejects when the promise is slower than the timeout', async () => {
    const slow = new Promise<string>((r) => setTimeout(() => r('late'), 200));
    await expect(withTimeout(slow, 20, 'http://x')).rejects.toThrow('요청 시간 초과');
  });
  it('resolves fast promises and passes through without timeout', async () => {
    expect(await withTimeout(Promise.resolve(1), 100, 'x')).toBe(1);
    expect(await withTimeout(Promise.resolve(2), undefined, 'x')).toBe(2);
  });
  it('propagates rejections', async () => {
    await expect(withTimeout(Promise.reject(new Error('bad')), 100, 'x')).rejects.toThrow('bad');
  });
});

describe('networkError', () => {
  it('names the host and cause, without the full url', () => {
    const e = networkError('https://host.example/v1/secret?key=abc', new Error('ECONNREFUSED'));
    expect(e.message).toContain('host.example');
    expect(e.message).toContain('ECONNREFUSED');
    expect(e.message).not.toContain('abc');
  });
});

describe('secret helpers', () => {
  const fakeStore = () => {
    const m = new Map<string, string>();
    return { m, getSecret: (id: string) => m.get(id) ?? null, setSecret: (id: string, v: string) => void m.set(id, v) };
  };

  it('feature-detects secretStorage', () => {
    expect(getSecretStore({} as never)).toBeNull();
    expect(getSecretStore({ secretStorage: fakeStore() } as never)).not.toBeNull();
  });

  it('moves keys to secret storage and blanks them in data.json', () => {
    const store = fakeStore();
    const s = structuredClone(DEFAULT_SETTINGS);
    s.transcribe.apiKey = 'k1';
    s.llm.apiKey = 'k2';
    const persisted = storeApiKeys(store, s);
    expect(persisted.transcribe.apiKey).toBe('');
    expect(persisted.llm.apiKey).toBe('');
    expect(s.transcribe.apiKey).toBe('k1'); // in-memory settings untouched
    const loaded = loadApiKeys(store, structuredClone(DEFAULT_SETTINGS));
    expect(loaded.transcribe.apiKey).toBe('k1');
    expect(loaded.llm.apiKey).toBe('k2');
  });

  it('falls back to data.json when there is no secret storage', () => {
    const s = structuredClone(DEFAULT_SETTINGS);
    s.transcribe.apiKey = 'k1';
    expect(storeApiKeys(null, s).transcribe.apiKey).toBe('k1');
    expect(loadApiKeys(null, s).transcribe.apiKey).toBe('k1');
  });
});
