import type { UndoRecord } from '../../app/undo';

/** The last undoable edit of the session (kept until the next one replaces it). */
export class UndoStore {
  last: UndoRecord | null = null;
  private readonly listeners = new Set<() => void>();

  set(r: UndoRecord): void {
    this.last = r;
    for (const fn of this.listeners) fn();
  }

  clear(): void {
    this.last = null;
    for (const fn of this.listeners) fn();
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }
}
