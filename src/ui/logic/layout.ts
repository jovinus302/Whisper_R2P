export type WidthClass = 'r2p-w-narrow' | 'r2p-w-medium' | 'r2p-w-wide';
export const NARROW_MAX = 599;
export const WIDE_MIN = 1024;

/** Layout class from the width of the view's own container (not the window). */
export function widthClass(px: number): WidthClass {
  if (px <= NARROW_MAX) return 'r2p-w-narrow';
  if (px >= WIDE_MIN) return 'r2p-w-wide';
  return 'r2p-w-medium';
}
