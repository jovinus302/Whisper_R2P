import { describe, expect, it } from 'vitest';
import { diffLines } from '../../src/ui/logic/diff';

describe('diffLines', () => {
  it('identical text is all same', () => {
    expect(diffLines('a\nb', 'a\nb')).toEqual([
      { op: 'same', text: 'a' },
      { op: 'same', text: 'b' },
    ]);
  });
  it('pure add and pure delete', () => {
    expect(diffLines('', 'x')).toEqual([{ op: 'add', text: 'x' }]);
    expect(diffLines('x', '')).toEqual([{ op: 'del', text: 'x' }]);
    expect(diffLines('', '')).toEqual([]);
  });
  it('change in the middle', () => {
    expect(diffLines('a\nb\nc', 'a\nB\nc')).toEqual([
      { op: 'same', text: 'a' },
      { op: 'del', text: 'b' },
      { op: 'add', text: 'B' },
      { op: 'same', text: 'c' },
    ]);
  });
  it('large input falls back to delete all + add all', () => {
    const a = Array.from({ length: 250 }, (_, i) => `a${i}`).join('\n');
    const b = Array.from({ length: 250 }, (_, i) => `b${i}`).join('\n');
    const d = diffLines(a, b);
    expect(d).toHaveLength(500);
    expect(d[0].op).toBe('del');
    expect(d[499].op).toBe('add');
  });
});
