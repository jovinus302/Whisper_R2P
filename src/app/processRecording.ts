import { inspectAudio, releaseAudio } from '../audio';
import { listProjects, readProjectContext } from '../context';
import {
  transcribeRecording,
  type CancelFlag,
  type FailedSegment,
  type PipelineProgress,
  type PipelineStage,
} from '../pipeline/transcribeRecording';
import type { AudioSource, MeetingMeta } from '../types';
import { UNSORTED_PROJECT, localDate, normalizeForCompare, normalizeRoot } from '../vault';
import { notesConfig, type AppDeps } from './deps';
import { FinalizeCancelledError, summarizeAndWrite, type FinalizeResult, type FinalizeStage } from './finalize';
import { glossaryTerms, mergeTerms } from './hints';

export interface RecordingInput {
  source: AudioSource;
  /** Empty = file name without extension. */
  title: string;
  /** Existing or new project name; empty/undefined = decide automatically. */
  project?: string;
  attendees: string[];
  /** Local start time of the meeting (date/time of the note). */
  startedAt: Date;
}

export type RecordingStage = PipelineStage | FinalizeStage;

export interface RecordingProgress {
  stage: RecordingStage;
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
  onPlanMismatch?: () => Promise<'restart' | 'abort'>;
}

export type ProcessRecordingResult =
  | { status: 'duplicate'; notePath: string }
  | { status: 'partial'; failed: FailedSegment[]; segmentCount: number }
  | { status: 'cancelled' }
  | { status: 'aborted' }
  | {
      status: 'done';
      notePath: string;
      segmentCount: number;
      /** True when segments from an earlier run were reused. */
      resumed: boolean;
      final: FinalizeResult;
    };

export function titleFromFileName(name: string): string {
  const t = name.replace(/\.[A-Za-z0-9]{1,5}$/, '').trim();
  return t === '' ? '회의' : t;
}

export function hhmm(d: Date): string {
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** Terms handed to the transcriber: default glossary from settings plus the chosen project's glossary section. */
export async function transcriptionGlossary(deps: AppDeps, project: string | undefined): Promise<string[]> {
  const root = normalizeRoot(notesConfig(deps.settings).rootFolder);
  let fromProject: string[] = [];
  const wanted = project?.trim() ?? '';
  if (wanted !== '' && wanted !== UNSORTED_PROJECT) {
    try {
      const key = normalizeForCompare(wanted);
      const existing = (await listProjects(deps.vault, root)).find((p) => normalizeForCompare(p) === key);
      const ctx = existing ? await readProjectContext(deps.vault, root, existing) : null;
      if (ctx) fromProject = glossaryTerms(ctx.glossary);
    } catch {
      /* hints are optional */
    }
  }
  return mergeTerms(deps.settings.glossary, fromProject);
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
  if (!opts.allowDuplicate) {
    const existing = await deps.jobs.isProcessed(pre.fingerprint);
    if (existing !== null && (await deps.vault.exists(existing))) return { status: 'duplicate', notePath: existing };
  }
  const priorJob = await deps.jobs.loadJob(pre.fingerprint);
  const resumed = !!priorJob && (priorJob.summary !== null || priorJob.segments.some((s) => s.status === 'done'));

  const glossary = await transcriptionGlossary(deps, input.project);
  const attendees = input.attendees.map((a) => a.trim()).filter((a) => a !== '');
  let segmentCount = 0;
  const emit = (stage: RecordingStage, segmentIndex = 0): void => opts.onProgress?.({ stage, segmentIndex, segmentCount });

  const t = await transcribeRecording(
    { llm: deps.transcribeLlm, jobs: deps.jobs, settings: deps.settings },
    source,
    {
      glossary,
      attendees,
      allowGaps: opts.allowGaps,
      signal: opts.signal,
      onPlanMismatch: opts.onPlanMismatch,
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
  };

  let final: FinalizeResult;
  try {
    final = await summarizeAndWrite(deps, {
      meta,
      transcript: t.transcript,
      stored: job.summary,
      onSummary: (s) => deps.jobs.setSummary(job, s),
      onStage: (stage) => emit(stage),
      signal: opts.signal,
    });
  } catch (e) {
    if (e instanceof FinalizeCancelledError) return { status: 'cancelled' }; // job keeps transcript (and summary)
    throw e;
  }

  const notePath = final.meeting.meetingPath;
  await deps.jobs.setNotes(job, final.written);
  await deps.jobs.recordProcessed(info.fingerprint, notePath);
  await deps.jobs.completeJob(job);
  emit('done');
  return { status: 'done', notePath, segmentCount, resumed, final };
}
