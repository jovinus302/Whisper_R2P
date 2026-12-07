import { inspectAudio, releaseAudio } from '../audio';
import {
  transcribeRecording,
  type CancelFlag,
  type FailedSegment,
  type PipelineProgress,
  type PipelineStage,
} from '../pipeline/transcribeRecording';
import { applyRulesToTranscript } from '../glossary/apply';
import { compileRules } from '../glossary/match';
import type { TermRule } from '../glossary/rule';
import type { JobState } from '../jobs/store';
import type { AudioSource, MeetingMeta } from '../types';
import {
  CanonicalLockedError,
  assertReprocessable,
  localDate,
  recordTermFixes,
  type MeetingDoc,
} from '../vault';
import type { AppDeps } from './deps';
import { FinalizeCancelledError, summarizeAndWrite, type FinalizeResult, type FinalizeStage } from './finalize';
import { vocabularyHints } from './hints';

export interface RecordingInput {
  source: AudioSource;
  /** Empty = file name without extension. */
  title: string;
  /** Existing or new project name; empty/undefined = decide automatically. */
  project?: string;
  attendees: string[];
  /** Local start time of the meeting (date/time of the note). */
  startedAt: Date;
  /** The title is a placeholder (prefilled file name), not typed by the user. Empty title is always automatic. */
  titleAuto?: boolean;
}

export type RecordingStage = PipelineStage | FinalizeStage;

export interface RecordingProgress {
  stage: RecordingStage;
  /** Speaker-matching progress (stage 'speakers'). */
  voice?: { done: number; total: number };
  /** Segment being transcribed (0-based), 0 otherwise. */
  segmentIndex: number;
  segmentCount: number;
}

export interface ProcessRecordingOptions {
  onProgress?: (p: RecordingProgress) => void;
  signal?: CancelFlag;
  /** Save even if some segments failed (the transcript note then marks the failed time ranges). */
  allowGaps?: boolean;
  /** Process again although the same recording was processed before. */
  allowDuplicate?: boolean;
  /**
   * With `allowDuplicate`: 'update' (default) rewrites the existing meeting note in place (history keeps the old
   * summary, notes and text outside the managed blocks stay); 'copy' creates a second note as before.
   */
  duplicateMode?: 'update' | 'copy';
  /** With `allowDuplicate`: transcribe again instead of reusing the cached segments. Default false. */
  retranscribe?: boolean;
  /** Allow replacing the summary of a note that was marked reviewed. Default false (result 'locked'). */
  overwriteReviewed?: boolean;
  onPlanMismatch?: () => Promise<'restart' | 'abort'>;
  /** The job of this recording is known (new or stored). */
  onJob?: (job: JobState) => void;
  /** Automatic retrying of an unavailable server was given up: stop walking the segments. */
  outageGaveUp?: () => boolean;
  /** The user chose to skip the speaker-matching stage. */
  voiceSkip?: () => boolean;
  /** A message about the speaker-matching stage for the user. */
  onNotice?: (text: string) => void;
}

export type ProcessRecordingResult =
  | { status: 'duplicate'; notePath: string }
  | { status: 'locked'; notePath: string }
  | { status: 'partial'; failed: FailedSegment[]; segmentCount: number }
  | { status: 'cancelled' }
  | { status: 'aborted' }
  | {
      status: 'done';
      notePath: string;
      segmentCount: number;
      /** True when segments from an earlier run were reused. */
      resumed: boolean;
      /** 'update' = an existing note was rewritten in place, 'copy' = a second note was created, null = first run. */
      reprocessed: 'update' | 'copy' | null;
      final: FinalizeResult;
      /** Places changed by the glossary's automatic correction (0 = none). */
      termFixCount: number;
    };

export function titleFromFileName(name: string): string {
  const t = name.replace(/\.[A-Za-z0-9]{1,5}$/, '').trim();
  return t === '' ? '회의' : t;
}

export function hhmm(d: Date): string {
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** Terms handed to the transcriber and summarizer (see `vocabularyHints`). Kept for callers that only need the list. */
export async function transcriptionGlossary(deps: AppDeps, project: string | undefined): Promise<string[]> {
  return (await vocabularyHints(deps, { project, attendees: [] })).terms;
}

/**
 * While the job is unfinished, keeps a temporary copy of the audio so it can be resumed without picking the file again.
 * Skipped when the setting is off or a valid copy exists already. Never throws: a failed write only means no copy.
 */
async function keepAudioCopy(deps: AppDeps, source: AudioSource, job: JobState): Promise<void> {
  const cache = deps.audioCache;
  if (!cache || deps.settings.keepAudioCopy === false) return;
  try {
    if (await cache.isValid(job.audioCache, source.blob.size)) return;
    const meta = await cache.store(job.fingerprint, source);
    if (meta) await deps.jobs.setAudioCache(job, meta);
  } catch {
    /* the run goes on without a copy */
  }
}

/**
 * Recording -> transcript (resumable) -> summary -> notes. Duplicate recordings are detected through the processed
 * index. The summary is stored in the job before notes are written; a rerun after a failed write reuses it.
 */
export async function processRecording(
  deps: AppDeps,
  input: RecordingInput,
  opts: ProcessRecordingOptions = {},
): Promise<ProcessRecordingResult> {
  const { source } = input;

  const pre = await inspectAudio(source);
  releaseAudio(pre);
  const processed = await deps.jobs.isProcessed(pre.fingerprint);
  const existing = processed !== null && (await deps.vault.exists(processed)) ? processed : null;
  if (existing !== null && !opts.allowDuplicate) return { status: 'duplicate', notePath: existing };

  const mode = opts.duplicateMode ?? 'update';
  const reprocessPath = existing !== null && mode === 'update' ? existing : null;
  const reprocessed: 'update' | 'copy' | null = existing === null ? null : mode;
  let existingProject = '';
  let reprocessDoc: MeetingDoc | null = null;
  if (reprocessPath !== null) {
    // Fail before any transcription cost when the note cannot be rewritten.
    try {
      const doc = await assertReprocessable(deps.vault, reprocessPath, !!opts.overwriteReviewed);
      reprocessDoc = doc;
      existingProject = doc.frontmatter.project?.trim() ?? '';
    } catch (e) {
      if (e instanceof CanonicalLockedError) return { status: 'locked', notePath: reprocessPath };
      throw e;
    }
  }

  let priorJob = await deps.jobs.loadJob(pre.fingerprint);
  if (existing !== null && priorJob) {
    // Processing again needs a fresh summary: drop the cached one (and the transcript when asked to).
    if (priorJob.completedAt !== undefined) {
      if (opts.retranscribe) {
        priorJob = await deps.jobs.createJob(pre.fingerprint, source.name, priorJob.basePlan ?? priorJob.plan);
      } else {
        delete priorJob.completedAt;
        await deps.jobs.setSummary(priorJob, null);
      }
    }
    // An unfinished job belongs to this same attempt (a resume): its finished segments and stored summary are kept.
  }
  const resumed = !!priorJob && (priorJob.summary !== null || priorJob.segments.some((s) => s.status === 'done'));

  const attendees = input.attendees.map((a) => a.trim()).filter((a) => a !== '');
  const vocab = await vocabularyHints(deps, {
    project: input.project?.trim() ? input.project : existingProject,
    attendees,
    meetingFixes: reprocessDoc?.frontmatter.termFixes,
  });
  let segmentCount = 0;
  const emit = (stage: RecordingStage, segmentIndex = 0): void => opts.onProgress?.({ stage, segmentIndex, segmentCount });

  const t = await transcribeRecording(
    { llm: deps.transcribeLlm, jobs: deps.jobs, settings: deps.settings, voice: deps.voice },
    source,
    {
      glossary: vocab.terms,
      misheard: vocab.misheard,
      attendees,
      allowGaps: opts.allowGaps,
      signal: opts.signal,
      onPlanMismatch: opts.onPlanMismatch,
      onJob: opts.onJob,
      beforeTranscribe: (job) => keepAudioCopy(deps, source, job),
      outageGaveUp: opts.outageGaveUp,
      voiceSkip: opts.voiceSkip,
      onNotice: opts.onNotice,
      onProgress: (p: PipelineProgress) => {
        segmentCount = p.segmentCount || segmentCount;
        opts.onProgress?.(p);
      },
    },
  );
  if (t.status === 'aborted') return { status: 'aborted' };
  if (t.status === 'cancelled') return { status: 'cancelled' };
  if (t.status === 'partial') return { status: 'partial', failed: t.failed, segmentCount: t.job.segments.length };

  const { job, info } = t;
  segmentCount = job.segments.length;
  const meta: MeetingMeta = {
    title: input.title.trim() !== '' ? input.title.trim() : titleFromFileName(source.name),
    date: localDate(input.startedAt),
    startTime: hhmm(input.startedAt),
    durationMin: Math.max(1, Math.round(info.durationSec / 60)),
    project: input.project?.trim() || undefined,
    attendees,
    sourceFile: source.name,
    fingerprint: info.fingerprint,
    autoTitle: input.titleAuto === true || input.title.trim() === '',
  };

  // Deterministic glossary correction BEFORE summary, title and project choice; the job keeps the raw stitched text.
  const fix =
    deps.settings.glossaryAutoFix !== false && vocab.rules.length > 0
      ? applyRulesToTranscript(t.transcript, compileRules(vocab.rules))
      : { transcript: t.transcript, count: 0, applied: [] as TermRule[] };

  let final: FinalizeResult;
  try {
    final = await summarizeAndWrite(deps, {
      meta,
      transcript: fix.transcript,
      stored: job.summary,
      glossary: vocab.terms,
      reprocessPath,
      force: !!opts.overwriteReviewed,
      onSummary: (s) => deps.jobs.setSummary(job, s),
      onStage: (stage) => emit(stage),
      signal: opts.signal,
    });
  } catch (e) {
    if (e instanceof FinalizeCancelledError) return { status: 'cancelled' }; // job keeps transcript (and summary)
    throw e;
  }

  const notePath = final.meeting.meetingPath;
  if (fix.applied.length > 0) {
    try {
      const rec = await recordTermFixes(deps.vault, notePath, fix.applied);
      for (const w of rec.written) if (!final.written.includes(w)) final.written.push(w);
    } catch {
      final.warnings.push('적용한 용어 교정을 회의 노트에 기록하지 못했습니다');
    }
  }
  await deps.jobs.setNotes(job, final.written);
  // A copy must not take over the fingerprint: the default in-place target stays the original note.
  if (reprocessed !== 'copy') await deps.jobs.recordProcessed(info.fingerprint, notePath);
  await deps.jobs.completeJob(job); // also drops the cache record from the job
  await deps.audioCache?.remove(job.fingerprint);
  emit('done');
  return { status: 'done', notePath, segmentCount, resumed, reprocessed, final, termFixCount: fix.count };
}
