import { Notice } from 'obsidian';
import { checkSummaryRedo, FinalizeCancelledError, loadMeeting, markSummaryStale, meetingOpBusy, resummarizeMeeting, type AppDeps } from '../app';
import type { R2PSettings } from '../types';
import { noticeError } from './util';
import { RedoMachine, type RedoKind, type RedoState } from './logic/summaryRedo';

const RETRY_MS = 10_000;
const MAX_RETRIES = 30;

export const REDO_PROGRESS = '화자 이름으로 요약을 다시 만드는 중입니다…';
export const REDO_DONE = '화자 이름으로 요약을 다시 만들었습니다. 이전 요약은 정리 이력에 있습니다.';
export const REDO_FAILED = '요약을 다시 만들지 못했습니다. 기존 요약은 그대로 두었습니다. 요약 탭의 ‘요약 다시 만들기’로 다시 시도할 수 있습니다.';
export const REDO_CANCELLED = '요약 다시 만들기를 취소했습니다.';
export const REDO_BUSY_SPEAKERS = '요약을 다시 만드는 중입니다. 끝난 뒤에 화자를 바꿔 주세요.';

/** What the scheduler needs from the plugin. */
export interface RedoHost {
  settings: R2PSettings;
  buildDeps(): AppDeps;
  runner: { writesVault(): boolean; targets(path: string): boolean };
  flows: { busy(path: string): boolean };
}

/**
 * Re-makes the summary of a meeting once, automatically, after the user's speaker assignment left no generic label
 * (see `checkSummaryRedo`). One per plugin; the meeting screen shows its state in the summary-tab banner.
 */
export class SummaryRedoScheduler {
  private readonly machine = new RedoMachine();
  private readonly subs = new Set<() => void>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly retries = new Map<string, number>();
  private readonly aborts = new Map<string, { aborted: boolean }>();
  private readonly manual = new Set<string>();
  private disposed = false;

  constructor(
    private readonly host: RedoHost,
    private readonly clock: () => number = () => Date.now(),
  ) {}

  subscribe(fn: () => void): () => void {
    this.subs.add(fn);
    return () => this.subs.delete(fn);
  }

  state(path: string): RedoState {
    return this.machine.state(path);
  }

  /** Auto run in progress or a manual re-summary of this meeting (both block speaker edits). */
  running(path: string): boolean {
    return this.machine.running(path) || this.manual.has(path);
  }

  scheduled(path: string): boolean {
    return this.machine.state(path).kind === 'scheduled';
  }

  markRunning(path: string): void {
    this.manual.add(path);
    this.emit();
  }

  markDone(path: string): void {
    this.manual.delete(path);
    this.emit();
  }

  /**
   * A speaker assignment finished: schedules the automatic re-summary when the meeting qualifies. Resolves true when a
   * run is scheduled (the caller then skips its own "summary is out of date" notice).
   */
  async notify(path: string, trigger: RedoKind): Promise<boolean> {
    try {
      const { doc, transcript } = await loadMeeting(this.host.buildDeps(), path);
      const check = checkSummaryRedo(doc, transcript, this.host.settings.autoResummarizeAfterSpeakers !== false);
      if (check.auto) {
        const s = this.machine.onSpeakerChange(path, trigger, this.clock());
        if (s.kind === 'scheduled') this.arm(path);
      } else {
        this.machine.drop(path);
        this.clear(path);
      }
    } catch {
      /* unreadable note: nothing to schedule */
    }
    this.emit();
    return this.scheduled(path);
  }

  /** The user left the meeting screen: a scheduled run starts now. */
  leave(path: string): void {
    if (!this.scheduled(path)) return;
    this.machine.leave(path, this.clock());
    this.arm(path);
    this.emit();
  }

  /** 지금 만들기. */
  runNow(path: string): void {
    if (!this.scheduled(path)) return;
    this.machine.expedite(path, this.clock());
    this.arm(path);
    this.emit();
  }

  /** 이번엔 안 함. */
  decline(path: string): void {
    this.clear(path);
    this.machine.decline(path);
    this.emit();
  }

  /** 취소: only before the notes are written. */
  cancel(path: string): void {
    const s = this.machine.state(path);
    if (s.kind !== 'running' || !s.abortable) return;
    const flag = this.aborts.get(path);
    if (flag) flag.aborted = true;
  }

  dispose(): void {
    this.disposed = true;
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    this.subs.clear();
  }

  private emit(): void {
    for (const f of [...this.subs]) {
      try {
        f();
      } catch {
        /* a view that went away */
      }
    }
  }

  private clear(path: string): void {
    const t = this.timers.get(path);
    if (t !== undefined) clearTimeout(t);
    this.timers.delete(path);
    this.retries.delete(path);
  }

  private arm(path: string, delayMs?: number): void {
    const t = this.timers.get(path);
    if (t !== undefined) clearTimeout(t);
    const s = this.machine.state(path);
    const delay = delayMs ?? (s.kind === 'scheduled' ? Math.max(0, s.dueAt - this.clock()) : 0);
    this.timers.set(
      path,
      setTimeout(() => {
        this.timers.delete(path);
        void this.fire(path);
      }, delay),
    );
  }

  private isBusy(path: string): boolean {
    const h = this.host;
    return h.runner.writesVault() || h.runner.targets(path) || h.flows.busy(path) || meetingOpBusy() || this.manual.has(path);
  }

  private async fire(path: string): Promise<void> {
    if (this.disposed || !this.scheduled(path)) return;
    if (this.isBusy(path)) {
      const n = (this.retries.get(path) ?? 0) + 1;
      if (n > MAX_RETRIES) {
        this.clear(path);
        this.machine.decline(path);
        await markSummaryStale(this.host.buildDeps(), path);
        this.emit();
        return;
      }
      this.retries.set(path, n);
      this.arm(path, RETRY_MS);
      return;
    }
    this.retries.delete(path);
    const deps = this.host.buildDeps();
    try {
      const { doc, transcript } = await loadMeeting(deps, path);
      if (!checkSummaryRedo(doc, transcript, this.host.settings.autoResummarizeAfterSpeakers !== false).auto) {
        this.machine.drop(path);
        this.emit();
        return;
      }
    } catch {
      this.machine.drop(path);
      this.emit();
      return;
    }

    const flag = { aborted: false };
    this.aborts.set(path, flag);
    this.machine.started(path);
    this.emit();
    const progress = new Notice(REDO_PROGRESS, 0);
    try {
      const r = await resummarizeMeeting(deps, path, {
        signal: flag,
        onStage: (stage) => {
          if (stage === 'write') {
            this.machine.writing(path);
            this.emit();
          }
        },
      });
      progress.hide();
      if (r.final.summaryError) {
        this.machine.decline(path);
        await markSummaryStale(deps, path);
        new Notice(REDO_FAILED, 10000);
      } else {
        this.machine.finished(path);
        new Notice(REDO_DONE, 6000);
        for (const w of r.warnings) new Notice(w, 8000);
        // speakers changed while the summary was being made: the new summary is already out of date
        const now = await loadMeeting(deps, path);
        const cur = now.transcript?.utterances.map((u) => u.speaker) ?? [];
        if (cur.length !== r.speakersUsed.length || cur.some((s, i) => s !== r.speakersUsed[i])) await markSummaryStale(deps, path);
      }
    } catch (e) {
      progress.hide();
      this.machine.decline(path);
      await markSummaryStale(deps, path);
      if (e instanceof FinalizeCancelledError) new Notice(REDO_CANCELLED, 6000);
      else {
        noticeError('요약을 다시 만들지 못했습니다', e);
        new Notice(REDO_FAILED, 10000);
      }
    } finally {
      this.aborts.delete(path);
      this.emit();
    }
  }
}
