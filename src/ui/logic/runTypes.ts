import type { FinalizeResult, RecordingStage } from '../../app';
import type { StepId } from './progress';
import type { GapNote } from './transcriptRows';

export type RunKind = 'recording' | 'pasted';

export type RunOutcome =
  | {
      type: 'done';
      notePath: string;
      title: string;
      titleAuto: boolean;
      final: FinalizeResult;
      segmentCount: number | null;
      resumed: boolean;
      reprocessed: 'update' | 'copy' | null;
      /** Parser notes of a pasted transcript. */
      parseWarnings: string[];
      /** Transcription quality warnings (also stored as gaps of the transcript note). */
      gaps: GapNote[];
      /** Places changed by the glossary's automatic correction (0 = none). */
      termFixCount: number;
    }
  | { type: 'duplicate'; notePath: string }
  | { type: 'locked'; notePath: string }
  | { type: 'partial'; failed: { index: number; error: string }[]; segmentCount: number }
  | { type: 'cancelled' }
  | { type: 'aborted' }
  | { type: 'error'; error: unknown };

/** The run is waiting for an unavailable server (automatic retry). */
export interface OutageView {
  kind: 'server' | 'rate_limited' | 'network';
  /** HTTP status of the failure, when there is one. */
  status: number | null;
  /** Number of the next automatic attempt (1-based). */
  attempt: number;
  /** Seconds until that attempt (0 = now). */
  retryInSec: number;
  /** The server is being checked with a small request right now. */
  probing: boolean;
  /** Waiting for the app to come back to the foreground. */
  paused: boolean;
  /** Seconds until the automatic retrying gives up. */
  giveUpInSec: number;
}

export interface RunSnapshot {
  kind: RunKind;
  /** The run imports already-written minutes (kind is 'pasted'). */
  minutes: boolean;
  title: string;
  fileName: string | null;
  phase: 'running' | 'cancelling' | 'finished';
  step: StepId;
  stage: RecordingStage | 'start';
  segmentIndex: number;
  segmentCount: number;
  /** Speaker matching by voice is running (stage 'speakers'): units embedded / units; total 0 while the model loads. */
  voice: { done: number; total: number } | null;
  /** The segment in progress is being asked again ('retry') or was split into smaller pieces ('split'). */
  note: 'retry' | 'split' | null;
  /** The segment count grew while the run was in progress. */
  grew: boolean;
  elapsedSec: number;
  remainingSec: number | null;
  /** 0..1, never decreasing during a run. */
  fraction: number;
  /** Length of the last period the app was in the background (>= 30 s), 0 when none. */
  hiddenSecLast: number;
  /** A request was interrupted by the app going to the background and is retried automatically on return. */
  waitingBackground: boolean;
  /** Waiting for an unavailable server, null otherwise. */
  outage: OutageView | null;
  /** Minutes of automatic retrying that ran out without the server coming back (set once the run has ended), else null. */
  outageGaveUpMin: number | null;
  /** A job from an earlier attempt is being continued. */
  resumed: boolean;
  /** Meeting note being rewritten (a reprocess of an existing meeting), when known. */
  targetPath: string | null;
  outcome: RunOutcome | null;
}
