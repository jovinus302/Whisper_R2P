import { describe, expect, it } from 'vitest';
import { avatarLabels } from '../../src/ui/logic/avatar';

describe('avatarLabels', () => {
  it('uses the first character when it is unique', () => {
    const m = avatarLabels(['김하늘', '이준', 'Bob']);
    expect([...m.values()]).toEqual(['김', '이', 'B']);
  });
  it('uses the character after the common prefix when first characters collide', () => {
    const m = avatarLabels(['참석자A', '참석자B', '참석자C', '참석자D']);
    expect([...m.values()]).toEqual(['A', 'B', 'C', 'D']);
    const n = avatarLabels(['김하늘', '김하나', '이준']);
    expect(n.get('김하늘')).toBe('늘');
    expect(n.get('김하나')).toBe('나');
    expect(n.get('이준')).toBe('이');
  });
  it('uses the number of unnamed speaker labels', () => {
    const m = avatarLabels(['화자 1', '화자 2', 'Speaker3', '화자 10']);
    expect([...m.values()]).toEqual(['1', '2', '3', '10']);
  });
  it('falls back to first character + index when still ambiguous', () => {
    const m = avatarLabels(['김', '김하늘']);
    expect(new Set(m.values()).size).toBe(2);
  });
  it('ignores duplicates and empty names', () => {
    const m = avatarLabels(['', '이준', '이준']);
    expect(m.size).toBe(1);
  });
});
