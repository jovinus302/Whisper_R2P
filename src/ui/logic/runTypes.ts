import type { FinalizeResult, RecordingStage } from '../../app';
import type { StepId } from './progress';
import type { GapNote } from './transcriptRows';

export type RunKind = 'recording' | 'pasted';

export type RunOutcome =
  | {
      type: 'done';
      notePath: string;
      title: string;
      final: FinalizeResult;
      segmentCount: number | null;
      resumed: boolean;
      reprocessed: 'update' | 'copy' | null;
      /** Parser notes of a pasted transcript. */
      parseWarnings: string[];
      /** Transcription quality warnings (also stored as gaps of the transcript note). */
      gaps: GapNote[];
    }
  | { type: 'duplicate'; notePath: string }
  | { type: 'locked'; notePath: string }
  | { type: 'partial'; failed: { index: number; error: string }[]; segmentCount: number }
  | { type: 'cancelled' }
  | { type: 'aborted' }
  | { type: 'error'; error: unknown };

export interface RunSnapshot {
  kind: RunKind;
  title: string;
  fileName: string | null;
  phase: 'running' | 'cancelling' | 'finished';
  step: StepId;
  stage: RecordingStage | 'start';
  segmentIndex: number;
  segmentCount: number;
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
  /** A job from an earlier attempt is being continued. */
  resumed: boolean;
  /** Meeting note being rewritten (a reprocess of an existing meeting), when known. */
  targetPath: string | null;
  outcome: RunOutcome | null;
}
