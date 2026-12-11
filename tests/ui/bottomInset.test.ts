import { describe, expect, it } from 'vitest';
import { computeBottomGap } from '../../src/ui/bottomInset';

describe('computeBottomGap', () => {
  it('is 0 without an Obsidian inset (desktop / unknown)', () => {
    expect(computeBottomGap(800, 800, 0)).toBe(0);
    expect(computeBottomGap(800, 800, NaN)).toBe(0);
    expect(computeBottomGap(NaN, 800, 48)).toBe(0);
  });
  it('lifts by the full inset when the workspace reaches the window bottom', () => {
    expect(computeBottomGap(823, 823, 48)).toBe(48);
  });
  it('is 0 when the workspace already ends above the inset (visible navbar)', () => {
    expect(computeBottomGap(760, 823, 48)).toBe(0);
    expect(computeBottomGap(775, 823, 48)).toBe(0);
  });
  it('covers only the part still under the bar', () => {
    expect(computeBottomGap(800, 823, 48)).toBe(25);
  });
});
