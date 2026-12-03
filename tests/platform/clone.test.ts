import { afterEach, describe, expect, it, vi } from 'vitest';
import { clonePlain } from '../../src/platform/clone';
import { DEFAULT_SETTINGS } from '../../src/types';

describe('clonePlain', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns a deep copy', () => {
    const copy = clonePlain(DEFAULT_SETTINGS);
    expect(copy).toEqual(DEFAULT_SETTINGS);
    expect(copy).not.toBe(DEFAULT_SETTINGS);
    expect(copy.transcribe).not.toBe(DEFAULT_SETTINGS.transcribe);
    expect(copy.glossary).not.toBe(DEFAULT_SETTINGS.glossary);
  });

  it('still works where structuredClone does not exist (WebView older than Chrome 98)', () => {
    vi.stubGlobal('structuredClone', undefined);
    const copy = clonePlain(DEFAULT_SETTINGS);
    expect(copy).toEqual(DEFAULT_SETTINGS);
    expect(copy.llm).not.toBe(DEFAULT_SETTINGS.llm);
  });
});
