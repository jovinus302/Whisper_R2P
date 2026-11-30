import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '../src/types';

describe('smoke', () => {
  it('has sane defaults', () => {
    expect(DEFAULT_SETTINGS.maxSegmentSeconds).toBe(900);
    expect(DEFAULT_SETTINGS.maxSegmentBytes).toBe(20_000_000);
    expect('settingsVersion' in DEFAULT_SETTINGS).toBe(false);
    expect(DEFAULT_SETTINGS.rootFolder).toBe('R2P');
  });
});
