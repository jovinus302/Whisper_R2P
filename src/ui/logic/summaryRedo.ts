/**
 * State machine of the automatic re-summary after speakers got their names. Pure (no timers, no Obsidian): the
 * scheduler owns the clock. States per meeting path: idle, scheduled (due at a time), running (abortable until the
 * notes are written) and declined (this app session only).
 */
export const ROW_QUIET_MS = 20_000;

export type RedoKind = 'batch' | 'row';

export type RedoState =
  | { kind: 'idle' }
  | { kind: 'scheduled'; dueAt: number; trigger: RedoKind }
  | { kind: 'running'; abortable: boolean }
  | { kind: 'declined' };

export class RedoMachine {
  private readonly states = new Map<string, RedoState>();

  state(path: string): RedoState {
    return this.states.get(path) ?? { kind: 'idle' };
  }

  /** A speaker assignment finished and the meeting qualifies. Batch operations are due at once, row edits after a quiet time. */
  onSpeakerChange(path: string, trigger: RedoKind, now: number): RedoState {
    const cur = this.state(path);
    if (cur.kind === 'running' || cur.kind === 'declined') return cur;
    const next: RedoState = { kind: 'scheduled', dueAt: now + (trigger === 'batch' ? 0 : ROW_QUIET_MS), trigger };
    this.states.set(path, next);
    return next;
  }

  /** The user left the meeting screen: a scheduled run starts at once. */
  leave(path: string, now: number): RedoState {
    const cur = this.state(path);
    if (cur.kind !== 'scheduled') return cur;
    const next: RedoState = { ...cur, dueAt: now };
    this.states.set(path, next);
    return next;
  }

  /** 지금 만들기. */
  expedite(path: string, now: number): RedoState {
    return this.leave(path, now);
  }

  /** 이번엔 안 함. */
  decline(path: string): void {
    this.states.set(path, { kind: 'declined' });
  }

  started(path: string): void {
    this.states.set(path, { kind: 'running', abortable: true });
  }

  /** The notes are being written: cancelling is no longer possible. */
  writing(path: string): void {
    if (this.state(path).kind === 'running') this.states.set(path, { kind: 'running', abortable: false });
  }

  finished(path: string): void {
    this.states.set(path, { kind: 'idle' });
  }

  /** Back to idle without losing a decline (used when a scheduled run is dropped because the meeting no longer qualifies). */
  drop(path: string): void {
    if (this.state(path).kind === 'scheduled') this.states.set(path, { kind: 'idle' });
  }

  running(path: string): boolean {
    return this.state(path).kind === 'running';
  }

  /** Due scheduled paths at `now`. */
  due(now: number): string[] {
    const out: string[] = [];
    for (const [p, s] of this.states) if (s.kind === 'scheduled' && s.dueAt <= now) out.push(p);
    return out;
  }
}
