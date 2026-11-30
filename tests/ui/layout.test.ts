import { describe, expect, it } from 'vitest';
import { widthClass } from '../../src/ui/logic/layout';

describe('widthClass', () => {
  it('uses the documented breakpoints', () => {
    expect(widthClass(0)).toBe('r2p-w-narrow');
    expect(widthClass(599)).toBe('r2p-w-narrow');
    expect(widthClass(600)).toBe('r2p-w-medium');
    expect(widthClass(1023)).toBe('r2p-w-medium');
    expect(widthClass(1024)).toBe('r2p-w-wide');
    expect(widthClass(2000)).toBe('r2p-w-wide');
  });
});
