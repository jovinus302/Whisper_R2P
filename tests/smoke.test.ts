import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '../src/types';

describe('smoke', () => {
  it('has sane defaults', () => {
    expect(DEFAULT_SETTINGS.maxSegmentSeconds).toBe(300);
    expect(DEFAULT_SETTINGS.rootFolder).toBe('R2P');
  });
});
