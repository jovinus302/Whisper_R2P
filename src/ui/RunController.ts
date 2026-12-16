import { Notice, type App } from 'obsidian';
import { meetingOpBusy } from '../app/assignProject';
import {
  FinalizeCancelledError,
  loadMeeting,
  processImportedMinutes,
  processPastedTranscript,
  processRecording,
  type AppDeps,
  type FinalizeStage,
  type ProcessRecordingResult,
  type RecordingProgress,
} from '../app';
import type { OutageController, OutageState } from '../gateway/outage';
import type { JobState } from '../jobs/store';
import type { MeetingFormValues } from './MeetingForm';
import { LOCAL_KEYS, loadLocal, saveLocal } from './localState';
import { friendlyError } from './logic/errors';
import {
  estimateRemainingSec,
  onSegmentEvent,
  overallFraction,
  perSegmentSec,
  SAVE_SEC,
  stepOf,
  SUMMARIZE_SEC,
  type SegmentTimer,
  type StepId,
} from './logic/progress';
import type { OutageView, RunKind, RunOutcome, RunSnapshot } from './logic/runTypes';
import type { GapNote } from './logic/transcriptRows';
import { etaText, gapNotes, statusText } from './logic/runView';
import { localDate } from '../vault';
import { hhmm } from '../app/processRecording';
import { acquireWakeLock, noticeWithAction, type WakeLockHandle } from './util';

export type { RunKind, RunOutcome, RunSnapshot } from './logic/runTypes';

export interface RecordingRequest {
  file: File;
  form: MeetingFormValues;
  /** Planned audio seconds per segment (null = unknown). */
  segmentAudioSec: number | null;
}
export interface PastedRequest {
  text: string;
  form: MeetingFormValues;
  /** Already-written minutes (not a transcript): store/restructure them as a meeting. */
  minutes?: { mode: 'restructure' | 'verbatim'; roleMap?: Record<string, string> };
}
export interface RerunOptions {
  allowGaps?: boolean;
  allowDuplicate?: boolean;
  duplicateMode?: 'update' | 'copy';
  retranscribe?: boolean;
  overwriteReviewed?: boolean;
  /** Minutes import: save the text as written, without the model. */
  minutesVerbatim?: boolean;
}

export interface RunHooks {
  /** A stored job was made with a different segmentation. */
  confirmPlanMismatch: () => Promise<'restart' | 'abort'>;
  /** Opens the R2P view at the home screen (progress notice clicked). */
  openView: () => void;
  /** Opens the finished meeting in the R2P view. */
  openMeeting: (path: string) => void;
  /** The R2P view is open (anywhere): it shows the run inline. */
  viewIsOpen: () => boolean;
}

export interface Draft {
  title: string;
  project: string;
  attendees: string[];
  startedAt: string;
  savedAt: number;
}

const DRAFT_TTL_MS = 30 * 24 * 3600 * 1000;
const draftKey = (name: string, size: number): string => `${name}|${size}`;

export function loadDraft(app: App, name: string, size: number): Draft | null {
  const all = loadLocal<Record<string, Draft>>(app, LOCAL_KEYS.drafts, {});
  const d = all?.[draftKey(name, size)];
  return d && typeof d.title === 'string' ? d : null;
}

function saveDraft(app: App, file: File, v: MeetingFormValues): void {
  const all = { ...(loadLocal<Record<string, Draft>>(app, LOCAL_KEYS.drafts, {}) ?? {}) };
  const now = Date.now();
  for (const k of Object.keys(all)) if (now - (all[k]?.savedAt ?? 0) > DRAFT_TTL_MS) delete all[k];
  all[draftKey(file.name, file.size)] = { title: v.title, project: v.project, attendees: v.attendees, startedAt: v.startedAt.toISOString(), savedAt: now };
  saveLocal(app, LOCAL_KEYS.drafts, all);
}

function deleteDraft(app: App, file: File): void {
  const all = { ...(loadLocal<Record<string, Draft>>(app, LOCAL_KEYS.drafts, {}) ?? {}) };
  delete all[draftKey(file.name, file.size)];
  saveLocal(app, LOCAL_KEYS.drafts, all);
}

type Request = { kind: 'recording'; req: RecordingRequest; opts: RerunOptions } | { kind: 'pasted'; req: PastedRequest };

const nowSec = (): number => performance.now() / 1000;

/** Voice-stage messages already shown in this session (each at most once). */
const shownVoiceNotices = new Set<string>();

/**
 * One processing run at a time, owned by the plugin: it keeps going when the modal that started it is closed or the user
 * navigates. Modals and the R2P view are only views over `snapshot()`.
 */
export class RunController {
  private readonly subs = new Set<(s: RunSnapshot | null) => void>();
  private request: Request | null = null;
  private abort: AbortController | null = null;
  private wake: WakeLockHandle | null = null;
  private timerId: number | null = null;
  private notice: Notice | null = null;
  private snap: RunSnapshot | null = null;
  private running = false;

  // Live state of the current run.
  private startedAt = 0;
  private step: StepId = 'split';
  private stage: RunSnapshot['stage'] = 'start';
  private segIndex = 0;
  private segCount = 0;
  private firstCount = 0;
  private grew = false;
  private note: 'retry' | 'split' | null = null;
  private voice: { done: number; total: number } | null = null;
  private voiceStartedAt = 0;
  private voiceSkipped = false;
  private stepStartedAt = 0;
  private segTimer: SegmentTimer | null = null;
  private timerHiddenAtStart = 0;
  private observed: number[] = [];
  private fraction = 0;
  private resumed = false;
  private targetPath: string | null = null;
  private lastNotePath: string | null = null;
  private cancelling = false;
  private waitingBackground = false;
  private job: JobState | null = null;
  private stopMarked = false;
  private gaveUpMin: number | null = null;
  private readonly unsubOutage: (() => void) | null;

  // Time the app spent in the background.
  private hiddenAt: number | null = null;
  private hiddenTotal = 0;
  private hiddenSecLast = 0;
  private readonly onVisibility = (): void => {
    if (document.visibilityState === 'hidden') {
      if (this.hiddenAt === null) this.hiddenAt = nowSec();
      return;
    }
    if (this.hiddenAt !== null) {
      const d = nowSec() - this.hiddenAt;
      this.hiddenTotal += d;
      this.hiddenAt = null;
      if (this.running && d >= 30) this.hiddenSecLast = d;
      if (this.running) this.emit();
    }
  };

  constructor(
    private readonly app: App,
    private readonly getDeps: () => AppDeps,
    private readonly hooks: RunHooks,
    private readonly outage: OutageController | null = null,
  ) {
    document.addEventListener('visibilitychange', this.onVisibility);
    this.unsubOutage = outage ? outage.subscribe((s) => this.onOutage(s)) : null;
  }

  snapshot(): RunSnapshot | null {
    return this.snap;
  }

  isBusy(): boolean {
    return this.running;
  }

  /** A run is writing notes or project context right now. */
  writesVault(): boolean {
    return this.running && (this.step === 'summarize' || this.step === 'save');
  }

  /** The current run targets this meeting note (reprocess in place). */
  targets(path: string): boolean {
    return this.running && this.targetPath === path;
  }

  subscribe(fn: (s: RunSnapshot | null) => void): () => void {
    this.subs.add(fn);
    this.hideNotice();
    if (this.snap) fn(this.snap);
    return () => {
      this.subs.delete(fn);
      if (this.running) this.syncNotice();
    };
  }

  /** Throws Error('busy') while another run is active. */
  startRecording(req: RecordingRequest, opts: RerunOptions = {}): void {
    if (this.running || meetingOpBusy()) throw new Error('busy');
    saveDraft(this.app, req.file, req.form);
    this.targetPath = null;
    this.lastNotePath = null;
    this.request = { kind: 'recording', req, opts };
    void this.execute();
  }

  startPasted(req: PastedRequest): void {
    if (this.running || meetingOpBusy()) throw new Error('busy');
    this.targetPath = null;
    this.lastNotePath = null;
    this.request = { kind: 'pasted', req };
    void this.execute();
  }

  /** Runs the last request again with merged options. */
  rerun(opts: RerunOptions = {}): void {
    if (this.running || !this.request) return;
    if (this.request.kind === 'recording') {
      this.request = { ...this.request, opts: { ...this.request.opts, ...opts } };
      if (opts.allowDuplicate) this.targetPath = this.lastNotePath;
    } else if (this.request.req.minutes && opts.minutesVerbatim) {
      this.request = { kind: 'pasted', req: { ...this.request.req, minutes: { ...this.request.req.minutes, mode: 'verbatim' } } };
    }
    void this.execute();
  }

  /** Explicit stop. The job keeps finished segments, so processing can continue later. */
  cancel(): void {
    if (!this.running || this.cancelling) return;
    this.cancelling = true;
    this.abort?.abort();
    this.outage?.cancel();
    this.emit();
  }

  /** "건너뛰기": the speaker-matching stage of this run stops and the model's labels are kept (stored in the job). */
  skipVoice(): void {
    if (!this.running || this.stage !== 'speakers' || this.voiceSkipped) return;
    this.voiceSkipped = true;
    this.emit();
  }

  /** "지금 다시 시도": ends the wait for an unavailable server at once. */
  retryNow(): void {
    this.outage?.retryNow();
  }

  /** True once the user asked to stop (the gateway client polls it while waiting for the app to return). */
  isCancelling(): boolean {
    return this.cancelling;
  }

  /** The gateway client waits for the app to come back to the foreground before retrying. */
  setBackgroundWait(waiting: boolean): void {
    if (this.waitingBackground === waiting) return;
    this.waitingBackground = waiting;
    if (this.running) this.emit();
  }

  /** Clears a finished snapshot after the user has seen the result. */
  dismiss(): void {
    if (this.running) return;
    this.snap = null;
    this.hideNotice();
    for (const fn of this.subs) fn(null);
  }

  dispose(): void {
    document.removeEventListener('visibilitychange', this.onVisibility);
    this.unsubOutage?.();
    this.outage?.cancel();
    this.abort?.abort();
    this.stopTimer();
    this.hideNotice();
    void this.wake?.release();
    this.subs.clear();
  }

  // ---------------------------------------------------------------- run

  private reset(kind: RunKind): void {
    const t = nowSec();
    this.startedAt = t;
    this.stepStartedAt = t;
    this.step = kind === 'recording' ? 'split' : 'summarize';
    this.stage = 'start';
    this.segIndex = 0;
    this.segCount = 0;
    this.firstCount = 0;
    this.grew = false;
    this.note = null;
    this.voice = null;
    this.voiceSkipped = false;
    this.segTimer = null;
    this.observed = [];
    this.fraction = 0;
    this.resumed = false;
    this.hiddenTotal = 0;
    this.hiddenAt = document.visibilityState === 'hidden' ? t : null;
    this.hiddenSecLast = 0;
    this.timerHiddenAtStart = 0;
    this.cancelling = false;
    this.waitingBackground = false;
    this.job = null;
    this.stopMarked = false;
    this.gaveUpMin = null;
  }

  private async execute(): Promise<void> {
    const r = this.request;
    if (!r) return;
    this.running = true;
    this.reset(r.kind);
    const abort = new AbortController();
    this.abort = abort;
    this.snap = null;
    this.outage?.beginRun();
    this.emit();
    this.timerId = window.setInterval(() => this.emit(), 1000);
    this.wake = await acquireWakeLock().catch(() => null);

    let outcome: RunOutcome;
    try {
      outcome = r.kind === 'recording' ? await this.runRecording(r.req, r.opts, abort) : await this.runPasted(r.req, abort);
    } catch (e) {
      outcome = e instanceof FinalizeCancelledError ? { type: 'cancelled' } : { type: 'error', error: e };
    }
    this.stopTimer();
    void this.wake?.release().catch(() => undefined);
    this.wake = null;
    this.abort = null;
    this.running = false;
    this.gaveUpMin = this.outage?.exhausted ? this.outage.totalMinutes() : null;
    this.outage?.endRun();
    if (outcome.type === 'cancelled' && this.stopMarked && this.job) void this.getDeps().jobs.setStopReason(this.job, null).catch(() => undefined);
    this.finish(outcome, r);
  }

  private async runRecording(req: RecordingRequest, opts: RerunOptions, abort: AbortController): Promise<RunOutcome> {
    const deps = this.getDeps();
    const f = req.file;
    const v = req.form;
    const res: ProcessRecordingResult = await processRecording(
      deps,
      {
        source: { blob: f, name: f.name, lastModified: f.lastModified },
        title: v.title,
        titleAuto: v.titleAuto,
        project: v.project,
        attendees: v.attendees,
        startedAt: v.startedAt,
      },
      {
        signal: abort.signal,
        allowGaps: opts.allowGaps,
        allowDuplicate: opts.allowDuplicate,
        duplicateMode: opts.duplicateMode,
        retranscribe: opts.retranscribe,
        overwriteReviewed: opts.overwriteReviewed,
        onPlanMismatch: this.hooks.confirmPlanMismatch,
        onJob: (job) => (this.job = job),
        outageGaveUp: () => this.outage?.exhausted === true,
        voiceSkip: () => this.voiceSkipped,
        onNotice: (text) => {
          if (shownVoiceNotices.has(text)) return;
          shownVoiceNotices.add(text);
          new Notice(text, 10000);
        },
        onProgress: (p) => this.onProgress(p, req.segmentAudioSec),
      },
    );
    switch (res.status) {
      case 'duplicate':
      case 'locked':
        this.lastNotePath = res.notePath;
        return { type: res.status, notePath: res.notePath };
      case 'partial':
        return { type: 'partial', failed: res.failed, segmentCount: res.segmentCount };
      case 'cancelled':
        return { type: 'cancelled' };
      case 'aborted':
        return { type: 'aborted' };
      case 'done': {
        this.lastNotePath = res.notePath;
        let gaps: GapNote[] = [];
        try {
          const m = await loadMeeting(deps, res.notePath);
          gaps = gapNotes(m.transcript?.gaps ?? []);
        } catch {
          gaps = [];
        }
        return {
          type: 'done',
          notePath: res.notePath,
          title: res.final.title,
          titleAuto: res.final.titleAuto,
          final: res.final,
          segmentCount: res.segmentCount,
          resumed: res.resumed,
          reprocessed: res.reprocessed,
          parseWarnings: [],
          gaps,
          termFixCount: res.termFixCount,
        };
      }
    }
  }

  private async runPasted(req: PastedRequest, abort: AbortController): Promise<RunOutcome> {
    const v = req.form;
    const onStage = (stage: FinalizeStage): void =>
      this.onProgress({ stage, segmentIndex: 0, segmentCount: 0 }, null);
    const r = req.minutes
      ? await processImportedMinutes(
          this.getDeps(),
          {
            text: req.text,
            title: v.title,
            titleAuto: v.titleAuto,
            project: v.project,
            attendees: v.attendees,
            date: localDate(v.startedAt),
            ...(v.timeKnown === false ? {} : { startTime: hhmm(v.startedAt) }),
            mode: req.minutes.mode,
            ...(req.minutes.roleMap ? { roleMap: req.minutes.roleMap } : {}),
          },
          onStage,
          abort.signal,
        )
      : await processPastedTranscript(
          this.getDeps(),
          { text: req.text, title: v.title, titleAuto: v.titleAuto, project: v.project, attendees: v.attendees, startedAt: v.startedAt },
          onStage,
          abort.signal,
        );
    return {
      type: 'done',
      notePath: r.notePath,
      title: r.final.title,
      titleAuto: r.final.titleAuto,
      final: r.final,
      segmentCount: null,
      resumed: false,
      reprocessed: null,
      parseWarnings: r.parseWarnings,
      gaps: [],
      termFixCount: r.termFixCount,
    };
  }

  private segmentAudioSec: number | null = null;

  private onProgress(p: RecordingProgress & { note?: 'retry' | 'split' }, segmentAudioSec: number | null): void {
    this.segmentAudioSec = segmentAudioSec;
    const t = nowSec();
    const prev = this.step;
    this.step = stepOf(p.stage, prev);
    if (this.step !== prev) this.stepStartedAt = t;
    this.stage = p.stage;
    if (p.stage === 'speakers') {
      if (this.voice === null) this.voiceStartedAt = t;
      this.voice = p.voice ?? this.voice ?? { done: 0, total: 0 };
    } else {
      this.voice = null;
    }
    this.hiddenSecLast = 0;
    if (p.segmentCount > 0) {
      if (this.firstCount === 0) this.firstCount = p.segmentCount;
      else if (p.segmentCount > this.segCount) this.grew = true;
      this.segCount = p.segmentCount;
    }
    if (p.stage === 'transcribe') {
      const r = onSegmentEvent(this.segTimer, p, t, this.hiddenSeconds() - this.timerHiddenAtStart);
      if (r.observed !== null && r.observed > 3) this.observed.push(r.observed);
      if (this.segTimer === null || r.timer.index !== this.segTimer.index || r.timer.startedAtSec !== this.segTimer.startedAtSec) {
        this.timerHiddenAtStart = this.hiddenSeconds();
      }
      this.segTimer = r.timer;
      this.segIndex = p.segmentIndex;
      this.note = p.note ?? null;
      if (!this.resumed && p.segmentIndex > 0 && this.observed.length === 0 && this.segTimer.index === p.segmentIndex && r.observed === null) {
        // First event already past segment 0: earlier segments came from a stored job.
        this.resumed = true;
      }
    } else {
      this.note = null;
    }
    this.emit();
  }

  private hiddenSeconds(): number {
    return this.hiddenTotal + (this.hiddenAt !== null ? nowSec() - this.hiddenAt : 0);
  }

  // ---------------------------------------------------------------- unavailable server

  /** The outage controller started or ended a wait: remember it in the job, and keep the screen on only while working. */
  private onOutage(s: OutageState | null): void {
    if (!this.running) return;
    if (s !== null && !this.stopMarked && this.job) {
      this.stopMarked = true;
      void this.getDeps().jobs.setStopReason(this.job, 'server').catch(() => undefined);
    }
    if (s !== null) {
      const w = this.wake;
      this.wake = null;
      void w?.release().catch(() => undefined);
    } else if (!this.wake) {
      void acquireWakeLock()
        .catch(() => null)
        .then((w) => {
          if (w && (!this.running || this.wake || this.outage?.state)) void w.release().catch(() => undefined);
          else if (w) this.wake = w;
        });
    }
    this.emit();
  }

  private outageView(): OutageView | null {
    const o = this.outage;
    const s = o?.state;
    if (!o || !s) return null;
    const now = o.now();
    return {
      kind: s.kind,
      status: s.status ?? null,
      attempt: s.attempt,
      retryInSec: Math.max(0, (s.nextAt - now) / 1000),
      probing: s.probing,
      paused: s.paused,
      giveUpInSec: Math.max(0, (s.giveUpAt - now) / 1000),
    };
  }

  // ---------------------------------------------------------------- snapshots

  private build(): RunSnapshot {
    const r = this.request;
    const kind: RunKind = r?.kind ?? 'recording';
    const t = nowSec();
    const hidden = this.hiddenSeconds();
    const sinceStep = Math.max(0, t - this.stepStartedAt);
    const sinceSeg = this.segTimer ? Math.max(0, t - this.segTimer.startedAtSec - (hidden - this.timerHiddenAtStart)) : 0;
    const per = perSegmentSec({ observedSegSec: this.observed, segmentAudioSec: this.segmentAudioSec });
    let remaining =
      kind === 'pasted' && this.step === 'summarize'
        ? estimateRemainingSec({ step: 'summarize', segmentIndex: 0, segmentCount: 0, observedSegSec: [], segmentAudioSec: null, sinceStepStartSec: sinceStep, includeSummarize: true })
        : estimateRemainingSec({
            step: this.step,
            segmentIndex: this.segIndex,
            segmentCount: this.segCount,
            observedSegSec: this.observed,
            segmentAudioSec: this.segmentAudioSec,
            sinceStepStartSec: this.step === 'transcribe' ? sinceSeg : sinceStep,
            includeSummarize: true,
          });
    if (this.stage === 'speakers' && this.voice) {
      const { done, total } = this.voice;
      const perUnit = done > 0 ? Math.max(0, t - this.voiceStartedAt) / done : 0;
      // The step is estimated from its own pace once it has one; until then only the later steps are counted.
      const left = total > 0 && done > 0 ? perUnit * (total - done) : 0;
      remaining = left + SUMMARIZE_SEC + SAVE_SEC;
    }
    const within = this.step === 'transcribe' ? sinceSeg / per : this.step === 'summarize' ? sinceStep / 60 : this.step === 'save' ? sinceStep / 20 : 0;
    this.fraction = Math.max(this.fraction, overallFraction(this.step, this.segIndex, this.segCount, kind, within));
    const minutes = r?.kind === 'pasted' && !!r.req.minutes;
    const title = r?.kind === 'recording' ? r.req.form.title.trim() || r.req.file.name.replace(/\.[A-Za-z0-9]{1,5}$/, '') : r?.req.form.title.trim() || (minutes ? '가져온 회의록' : '붙여넣은 전사문');
    return {
      kind,
      minutes,
      title,
      fileName: r?.kind === 'recording' ? r.req.file.name : null,
      phase: this.cancelling ? 'cancelling' : 'running',
      step: this.step,
      stage: this.stage,
      segmentIndex: this.segIndex,
      segmentCount: this.segCount,
      voice: this.stage === 'speakers' ? this.voice : null,
      note: this.note,
      grew: this.grew,
      elapsedSec: Math.max(0, t - this.startedAt),
      remainingSec: remaining,
      fraction: this.fraction,
      hiddenSecLast: this.hiddenSecLast,
      waitingBackground: this.waitingBackground,
      outage: this.outageView(),
      outageGaveUpMin: this.gaveUpMin,
      resumed: this.resumed,
      targetPath: this.targetPath,
      outcome: null,
    };
  }

  private emit(): void {
    if (!this.running) return;
    const s = this.build();
    this.snap = s;
    for (const fn of this.subs) fn(s);
    this.syncNotice();
  }

  private finish(outcome: RunOutcome, r: Request): void {
    const base = this.build();
    if (outcome.type === 'done') {
      this.fraction = 1;
      if (r.kind === 'recording') deleteDraft(this.app, r.req.file);
    } else if (outcome.type === 'duplicate' && r.kind === 'recording') {
      deleteDraft(this.app, r.req.file);
    }
    const s: RunSnapshot = {
      ...base,
      phase: 'finished',
      fraction: outcome.type === 'done' ? 1 : this.fraction,
      remainingSec: 0,
      targetPath: outcome.type === 'done' ? outcome.notePath : this.targetPath,
      outcome,
      resumed: this.resumed || (outcome.type === 'done' && outcome.resumed),
    };
    this.snap = s;
    this.hideNotice();
    if (this.subs.size > 0) {
      for (const fn of this.subs) fn(s);
      return;
    }
    // Nobody is looking: leave a notice behind.
    if (outcome.type === 'done') {
      noticeWithAction(`회의 노트를 만들었습니다: ${outcome.title}`, '열기', () => this.hooks.openMeeting(outcome.notePath), 15000);
    } else if (outcome.type === 'cancelled') {
      new Notice('R2P 처리를 중단했습니다. 홈 화면에서 이어서 처리할 수 있습니다.', 8000);
    } else {
      const msg = outcome.type === 'error' ? friendlyError(outcome.error).message : statusText(s);
      noticeWithAction(`R2P 처리가 멈췄습니다: ${msg}`, '보기', () => this.hooks.openView(), 15000);
    }
  }

  private stopTimer(): void {
    if (this.timerId !== null) window.clearInterval(this.timerId);
    this.timerId = null;
  }

  // ---------------------------------------------------------------- notice when nothing shows the run

  private syncNotice(): void {
    if (!this.running || this.subs.size > 0 || this.hooks.viewIsOpen()) {
      this.hideNotice();
      return;
    }
    const s = this.snap;
    if (!s) return;
    const text = `R2P: ${statusText(s)} · ${etaText(s)}`;
    if (!this.notice) {
      const n = new Notice(text, 0);
      const el = (n as unknown as { messageEl?: HTMLElement; noticeEl?: HTMLElement }).messageEl ?? (n as unknown as { noticeEl?: HTMLElement }).noticeEl;
      el?.addEventListener('click', () => this.hooks.openView());
      this.notice = n;
    } else {
      this.notice.setMessage(text);
    }
  }

  private hideNotice(): void {
    this.notice?.hide();
    this.notice = null;
  }
}
