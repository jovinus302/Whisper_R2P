import type { GatewayError } from './errors';
import type { VisibilitySource } from './visibility';

/** Waits between attempts while the server is down (the last entry repeats). */
export const OUTAGE_SCHEDULE_MS: readonly number[] = [30_000, 60_000, 120_000, 300_000];
/** A server-suggested Retry-After is honoured up to this limit. */
const MAX_RETRY_AFTER_MS = 30 * 60_000;

/** Failures that go away on their own: server errors, rate limiting and lost connections. */
export function isTransientError(e: unknown): e is GatewayError {
  if (!e || typeof e !== 'object') return false;
  const k = (e as { kind?: unknown }).kind;
  return (e as { name?: unknown }).name === 'GatewayError' && (k === 'server' || k === 'rate_limited' || k === 'network');
}

/** Wait before the `round`-th automatic attempt (1-based): 30 s, 1 min, 2 min, 5 min, then 5 min; Retry-After raises it. */
export function outageDelayMs(round: number, retryAfterMs?: number): number {
  const base = OUTAGE_SCHEDULE_MS[Math.min(Math.max(1, round), OUTAGE_SCHEDULE_MS.length) - 1];
  const ra = retryAfterMs !== undefined && Number.isFinite(retryAfterMs) ? Math.min(Math.max(0, retryAfterMs), MAX_RETRY_AFTER_MS) : 0;
  return Math.max(base, ra);
}

/** Time source of the controller (tests drive a fake one). */
export interface OutageClock {
  now(): number;
  /** Calls `fn` after `ms`; the returned function cancels it. */
  after(ms: number, fn: () => void): () => void;
}

export const realClock: OutageClock = {
  now: () => Date.now(),
  after: (ms, fn) => {
    const id = setTimeout(fn, ms);
    return () => clearTimeout(id);
  },
};

export interface OutageState {
  /** The failure being waited out. */
  kind: 'server' | 'rate_limited' | 'network';
  /** HTTP status of the failure (absent for network errors). */
  status: number | undefined;
  /** Number of the automatic attempt that comes next (1-based; counts up while the outage lasts). */
  attempt: number;
  /** Clock time of that attempt. */
  nextAt: number;
  /** The wait is over and the server is being checked with a small request. */
  probing: boolean;
  /** The wait is over but the app is in the background: retry when it is visible again. */
  paused: boolean;
  /** Clock time at which the automatic retrying gives up. */
  giveUpAt: number;
}

export interface OutageOptions {
  clock?: OutageClock;
  /** Total time in ms the controller keeps retrying; 0 = off. Read on every outage. */
  totalMs: () => number;
  visibility?: VisibilitySource;
  isCancelled?: () => boolean;
}

type Wake = 'timer' | 'now' | 'cancel';

/**
 * Shared by all gateway clients of one run. When a request still fails with a transient error after its quick retries,
 * `wait` holds the request in a waiting state (growing delays, then a cheap probe) until the server answers again or the
 * total time is used up. Only active between `beginRun` and `endRun`.
 */
export class OutageController {
  private readonly clock: OutageClock;
  private runActive = false;
  private episodeStart: number | null = null;
  private round = 0;
  private gaveUp = false;
  private cur: OutageState | null = null;
  private pending: Array<(w: Wake) => void> = [];
  private readonly subs = new Set<(s: OutageState | null) => void>();

  constructor(private readonly opts: OutageOptions) {
    this.clock = opts.clock ?? realClock;
  }

  beginRun(): void {
    this.runActive = true;
    this.episodeStart = null;
    this.round = 0;
    this.gaveUp = false;
    this.setState(null);
  }

  endRun(): void {
    this.runActive = false;
    this.episodeStart = null;
    this.round = 0;
    this.setState(null);
  }

  /** Waiting applies (a run is active and the setting is on). */
  get enabled(): boolean {
    return this.runActive && this.opts.totalMs() > 0;
  }

  /** The time ran out in this run: later failures are final at once. */
  get exhausted(): boolean {
    return this.gaveUp;
  }

  /** An outage is being waited out or was waited out earlier in this episode: clients keep their quick retries short. */
  get inEpisode(): boolean {
    return this.episodeStart !== null;
  }

  get state(): OutageState | null {
    return this.cur;
  }

  now(): number {
    return this.clock.now();
  }

  /** Total minutes configured (for messages). */
  totalMinutes(): number {
    return Math.round(this.opts.totalMs() / 60000);
  }

  subscribe(fn: (s: OutageState | null) => void): () => void {
    this.subs.add(fn);
    return () => this.subs.delete(fn);
  }

  /** A request succeeded: the outage is over. */
  noteSuccess(): void {
    if (this.episodeStart === null && this.round === 0) return;
    this.episodeStart = null;
    this.round = 0;
    this.setState(null);
  }

  /** "지금 다시 시도": ends the current wait. */
  retryNow(): void {
    this.wakeAll('now');
  }

  /** Ends the current wait because the user cancelled (also polled through `isCancelled`). */
  cancel(): void {
    this.wakeAll('cancel');
  }

  /**
   * Holds the caller until it should send its request again. `probe` returns null when the server answers (or answers
   * with something that is not an outage), or the error it got. False = give up (time used up or cancelled).
   */
  async wait(err: GatewayError, probe: () => Promise<GatewayError | null>): Promise<boolean> {
    if (!this.enabled || this.gaveUp) return false;
    const total = this.opts.totalMs();
    if (this.episodeStart === null) this.episodeStart = this.clock.now();
    let last = err;
    try {
      for (;;) {
        if (this.cancelled()) return false;
        const remaining = this.episodeStart + total - this.clock.now();
        if (remaining <= 0) {
          this.gaveUp = true;
          return false;
        }
        this.round++;
        const delay = Math.min(outageDelayMs(this.round, last.retryAfterMs), remaining);
        const nextAt = this.clock.now() + delay;
        const base = {
          kind: last.kind as OutageState['kind'],
          status: last.status,
          attempt: this.round,
          nextAt,
          giveUpAt: this.episodeStart + total,
        };
        this.setState({ ...base, probing: false, paused: false });
        if ((await this.sleep(delay)) === 'cancel' || this.cancelled()) return false;
        if (!(await this.untilVisible(base))) return false;
        this.setState({ ...base, probing: true, paused: false });
        const p = await probe();
        if (this.cancelled()) return false;
        if (p === null) return true;
        if (!isTransientError(p)) return true; // not an outage any more: the real request reports the real problem
        last = p;
      }
    } finally {
      // The state stays only while waiting; the next request (or the end of the run) decides what follows.
      this.setState(null);
    }
  }

  private cancelled(): boolean {
    return this.opts.isCancelled?.() === true;
  }

  /** After the timer: when the app is in the background, waits until it is visible (that time is not counted). */
  private async untilVisible(base: Omit<OutageState, 'probing' | 'paused'>): Promise<boolean> {
    const vis = this.opts.visibility;
    if (!vis || vis.isVisible()) return true;
    this.setState({ ...base, probing: false, paused: true });
    const since = this.clock.now();
    while (!vis.isVisible()) {
      if (this.cancelled()) return false;
      const r = await Promise.race([vis.waitVisible().then(() => 'vis' as const), this.woken()]);
      if (r === 'cancel') return false;
      if (r === 'now') break;
    }
    if (this.episodeStart !== null) this.episodeStart += this.clock.now() - since;
    return !this.cancelled();
  }

  /** Resolves only when the wait is ended from outside (cancel / retry now). */
  private woken(): Promise<Wake> {
    return new Promise<Wake>((resolve) => {
      const done = (w: Wake): void => {
        const i = this.pending.indexOf(done);
        if (i >= 0) this.pending.splice(i, 1);
        resolve(w);
      };
      this.pending.push(done);
    });
  }

  private sleep(ms: number): Promise<Wake> {
    return new Promise<Wake>((resolve) => {
      let cancelTimer: () => void = () => undefined;
      const done = (w: Wake): void => {
        cancelTimer();
        const i = this.pending.indexOf(done);
        if (i >= 0) this.pending.splice(i, 1);
        resolve(w);
      };
      this.pending.push(done);
      cancelTimer = this.clock.after(ms, () => done('timer'));
    });
  }

  private wakeAll(w: Wake): void {
    for (const fn of [...this.pending]) fn(w);
  }

  private setState(s: OutageState | null): void {
    this.cur = s;
    for (const fn of [...this.subs]) fn(s);
  }
}
