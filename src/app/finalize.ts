/**
 * Transcript -> notes. Same steps as `processMeeting` (src/context/pipeline.ts) but split so that the summary is
 * handed to `onSummary` BEFORE any note is written: a failed write then never repeats the (expensive) LLM call.
 */
import { FinalizeCancelledError, runMeetingPipeline, type MeetingStage } from '../context';
import type { MeetingMeta, Transcript } from '../types';
import {
  NotesError,
  normalizeRoot,
  scaffoldVault,
  type ContextWriteResult,
  type MeetingSummary,
  type ProjectChoice,
  type WriteMeetingResult,
} from '../vault';
import type { CancelFlag } from '../pipeline/transcribeRecording';
import { errorMessage, notesConfig, type AppDeps } from './deps';

/** Thrown by `summarizeAndWrite` / `processPastedTranscript` when cancelled before the notes were written. */
export { FinalizeCancelledError };

/** What is stored in the job between summarizing and writing. */
export interface StoredSummary {
  /** The project the user asked for ('' = automatic); the stored result is reused only for the same request. */
  requestedProject: string;
  choice: ProjectChoice;
  summary: MeetingSummary;
  model: string;
  warnings: string[];
}

export type FinalizeStage = MeetingStage;

export interface FinalizeInput {
  meta: MeetingMeta;
  transcript: Transcript;
  /** Previously stored summary (resume); reused instead of calling the LLM when it matches the request. */
  stored?: unknown;
  /** Terms the summary may use to normalise heard words; default: the settings glossary. */
  glossary?: string[];
  /** Existing meeting note to update in place instead of creating a new note. */
  reprocessPath?: string | null;
  /** Allow replacing the canonical of a 'reviewed' note (reprocess only). */
  force?: boolean;
  /** Called with the fresh summary before notes are written. */
  onSummary?: (s: StoredSummary) => Promise<void>;
  onStage?: (stage: FinalizeStage) => void;
  /** Checked before each stage; in-flight LLM results of a cancelled run are discarded (the summary stays stored). */
  signal?: CancelFlag;
}

export interface FinalizeResult {
  project: ProjectChoice;
  meeting: WriteMeetingResult;
  context: ContextWriteResult | null;
  written: string[];
  warnings: string[];
  summaryError: NotesError | null;
  summaryReused: boolean;
}

export function isStoredSummary(v: unknown, requestedProject: string): v is StoredSummary {
  if (!v || typeof v !== 'object') return false;
  const s = v as Partial<StoredSummary>;
  return (
    s.requestedProject === requestedProject &&
    typeof s.model === 'string' &&
    !!s.choice &&
    typeof s.choice.project === 'string' &&
    !!s.summary &&
    Array.isArray(s.summary.summary) &&
    Array.isArray(s.summary.actionItems)
  );
}

/** Creates the vault folder structure once (create-only, so safe to repeat). Never throws. */
export async function ensureScaffold(
  deps: AppDeps,
  force = false,
): Promise<{ written: string[]; skipped: string[]; error?: string }> {
  if (deps.settings.scaffolded && !force) return { written: [], skipped: [] };
  try {
    const r = await scaffoldVault(deps.vault, normalizeRoot(deps.settings.rootFolder), deps.now());
    deps.settings.scaffolded = true;
    await deps.persistSettings?.();
    return r;
  } catch (e) {
    return { written: [], skipped: [], error: errorMessage(e) };
  }
}

export async function summarizeAndWrite(deps: AppDeps, input: FinalizeInput): Promise<FinalizeResult> {
  const cfg = notesConfig(deps.settings);
  const now = deps.now();
  const requested = input.meta.project?.trim() ?? '';

  const scaffold = await ensureScaffold(deps);
  const warnings: string[] = [];
  if (scaffold.error) warnings.push(`초기 설정(폴더/안내 파일) 생성 실패: ${scaffold.error}`);

  const r = await runMeetingPipeline(
    { vault: deps.vault, llm: deps.llm, config: cfg, now: () => now },
    {
      meta: input.meta,
      transcript: input.transcript,
      reprocessPath: input.reprocessPath ?? null,
      force: !!input.force,
      glossary: input.glossary ?? deps.settings.glossary,
      reuse: isStoredSummary(input.stored, requested) ? input.stored : null,
      onSummary: input.onSummary ? (s) => input.onSummary!({ requestedProject: requested, ...s }) : undefined,
      onStage: input.onStage,
      signal: input.signal,
    },
  );
  return {
    project: r.project,
    meeting: r.meeting,
    context: r.context,
    written: r.written,
    warnings: [...warnings, ...r.warnings],
    summaryError: r.summaryError,
    summaryReused: r.summaryReused,
  };
}
