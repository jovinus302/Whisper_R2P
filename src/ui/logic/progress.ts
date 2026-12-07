import type { RecordingStage } from '../../app';
import { formatClock } from './transcriptRows';

export { formatClock };

/** The four stages the user sees: 분할 -> 전사 n/N -> 정리 -> 저장. */
export type StepId = 'split' | 'transcribe' | 'summarize' | 'save';
export const STEPS: readonly { id: StepId; label: string }[] = [
  { id: 'split', label: '분할' },
  { id: 'transcribe', label: '전사' },
  { id: 'summarize', label: '정리' },
  { id: 'save', label: '저장' },
];
/** Pasted transcripts skip splitting and transcription. */
export const PASTED_STEPS: readonly { id: StepId; label: string }[] = STEPS.filter((s) => s.id === 'summarize' || s.id === 'save');

/**
 * inspect/plan -> split; transcribe/stitch -> transcribe; summarize -> summarize; write/context/review -> save.
 * 'done' is sent twice (after the transcription and after the notes): it keeps the previous step, except that a
 * 'done' after the summary or the writing means saving is finished.
 */
export function stepOf(stage: RecordingStage | 'start', prev: StepId | null): StepId {
  switch (stage) {
    case 'start':
    case 'inspect':
    case 'plan':
      return 'split';
    case 'transcribe':
    case 'speakers':
    case 'stitch':
      return 'transcribe';
    case 'summarize':
      return 'summarize';
    case 'write':
    case 'context':
    case 'review':
      return 'save';
    case 'done':
      return prev === 'summarize' || prev === 'save' ? 'save' : (prev ?? 'transcribe');
  }
}

/** Processing seconds per audio second (a 15-minute segment takes about 60-90 s with a large request). */
export const PRIOR_RATIO = 0.1;
/** Used when the audio length is unknown. */
export const PRIOR_SEGMENT_SEC = 60;
export const SUMMARIZE_SEC = 60;
export const SAVE_SEC = 20;

export interface EtaInput {
  step: StepId;
  /** 0-based index of the segment in progress. */
  segmentIndex: number;
  /** Segments in the plan; it can grow while a run is in progress (splits). */
  segmentCount: number;
  /** Seconds the finished segments of THIS run took (retried or split segments and hidden periods excluded). */
  observedSegSec: number[];
  /** Planned average audio seconds per segment; null if unknown. */
  segmentAudioSec: number | null;
  /** Seconds since the current step (or current segment) began, hidden time excluded. */
  sinceStepStartSec: number;
  /** False when the summary is not produced by this run. */
  includeSummarize: boolean;
}

/** Per-segment estimate: the median of what was observed, else a ratio of the audio length, else a flat guess. */
export function perSegmentSec(i: Pick<EtaInput, 'observedSegSec' | 'segmentAudioSec'>): number {
  const obs = i.observedSegSec.filter((x) => Number.isFinite(x) && x > 0).sort((a, b) => a - b);
  if (obs.length > 0) {
    const m = Math.floor(obs.length / 2);
    return obs.length % 2 === 1 ? obs[m] : (obs[m - 1] + obs[m]) / 2;
  }
  return i.segmentAudioSec && i.segmentAudioSec > 0 ? i.segmentAudioSec * PRIOR_RATIO : PRIOR_SEGMENT_SEC;
}

/** Remaining seconds (>= 0), or null when nothing sensible can be said yet (still splitting). */
export function estimateRemainingSec(i: EtaInput): number | null {
  const since = Math.max(0, i.sinceStepStartSec);
  switch (i.step) {
    case 'split':
      return null;
    case 'transcribe': {
      const per = perSegmentSec(i);
      const left = Math.max(0, i.segmentCount - i.segmentIndex - 1);
      // The segment in progress is never "almost done" before it ends: keep at least a fifth of it.
      const current = Math.max(per * 0.2, per - since);
      return current + per * left + (i.includeSummarize ? SUMMARIZE_SEC : 0) + SAVE_SEC;
    }
    case 'summarize':
      return Math.max(10, SUMMARIZE_SEC - since) + SAVE_SEC;
    case 'save':
      return Math.max(5, SAVE_SEC - since);
  }
}

const SHARE_RECORDING: Record<StepId, [number, number]> = {
  split: [0, 0.03],
  transcribe: [0.03, 0.83],
  summarize: [0.83, 0.95],
  save: [0.95, 1],
};
const SHARE_PASTED: Record<StepId, [number, number]> = {
  split: [0, 0],
  transcribe: [0, 0],
  summarize: [0, 0.85],
  save: [0.85, 1],
};

/**
 * 0..1 across all steps. `within` (0..1) is the progress inside the current step; while transcribing it is the share of
 * the current segment that has probably elapsed. The result stays below 1: only a finished run shows a full bar.
 */
export function overallFraction(step: StepId, segmentIndex: number, segmentCount: number, kind: 'recording' | 'pasted', within = 0): number {
  const [from, to] = (kind === 'recording' ? SHARE_RECORDING : SHARE_PASTED)[step];
  const w = Math.min(1, Math.max(0, within));
  let inner = w;
  if (step === 'transcribe' && segmentCount > 0) inner = Math.min(1, (Math.max(0, segmentIndex) + Math.min(w, 0.95)) / segmentCount);
  return Math.min(0.99, from + (to - from) * inner);
}

/** '1분 미만', '약 4분', '약 1시간 10분'. */
export function formatDuration(sec: number): string {
  const s = Math.max(0, Math.round(Number.isFinite(sec) ? sec : 0));
  if (s < 60) return '1분 미만';
  const min = Math.round(s / 60);
  if (min < 60) return `약 ${min}분`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m === 0 ? `약 ${h}시간` : `약 ${h}시간 ${m}분`;
}

/** Per-segment clock kept by the controller; pure so the rules are testable. */
export interface SegmentTimer {
  /** Index of the segment in progress. */
  index: number;
  startedAtSec: number;
  /** The segment was requested again or split, so its duration says nothing about a normal segment. */
  disturbed: boolean;
}

/**
 * Applies one transcribe event. Returns the new timer and, when the previous segment finished normally, its duration.
 * A repeated index with a note is a retry or a split piece: the clock restarts and that segment is not observed.
 * `hiddenSince` is the amount of hidden (background) time since the timer started; a segment that overlapped
 * background time is not observed either.
 */
export function onSegmentEvent(
  t: SegmentTimer | null,
  e: { segmentIndex: number; note?: 'retry' | 'split' },
  nowSec: number,
  hiddenSinceStart = 0,
): { timer: SegmentTimer; observed: number | null } {
  if (t === null) return { timer: { index: e.segmentIndex, startedAtSec: nowSec, disturbed: !!e.note }, observed: null };
  if (e.segmentIndex !== t.index) {
    const ok = !t.disturbed && hiddenSinceStart <= 0 && e.segmentIndex > t.index;
    return {
      timer: { index: e.segmentIndex, startedAtSec: nowSec, disturbed: !!e.note },
      observed: ok ? Math.max(0, nowSec - t.startedAtSec) : null,
    };
  }
  return { timer: { index: t.index, startedAtSec: e.note ? nowSec : t.startedAtSec, disturbed: t.disturbed || !!e.note }, observed: null };
}
