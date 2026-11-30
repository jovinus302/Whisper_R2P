import { inspectAudio, planSegments, readSegment, releaseAudio } from '../audio';
import { continuityFrom, stitchTranscript, transcribeSegment } from '../transcript';
import type { PreviousHints } from '../transcript';
import { pendingSegments, planMatches } from '../jobs/store';
import type { JobState, JobStore } from '../jobs/store';
import type { AudioInfo, AudioSource, LlmClient, R2PSettings, SegmentPlan, SegmentTranscript, Transcript, Utterance } from '../types';

/** Everything the pipeline needs from the outside; all injectable so tests can use fakes. */
export interface PipelineDeps {
  llm: LlmClient;
  jobs: JobStore;
  settings: R2PSettings;
}

export type PipelineStage = 'inspect' | 'plan' | 'transcribe' | 'stitch' | 'done';

export interface PipelineProgress {
  stage: PipelineStage;
  /** Index of the segment being processed (0 outside the transcribe stage). */
  segmentIndex: number;
  /** Number of segments in the plan (0 before planning). */
  segmentCount: number;
}

/** Cooperative cancellation flag; an `AbortSignal` satisfies this. */
export interface CancelFlag {
  readonly aborted: boolean;
}

export interface TranscribeRecordingOptions {
  onProgress?: (p: PipelineProgress) => void;
  signal?: CancelFlag;
  /** Stitch even when some segments failed (the transcript then carries gap entries). */
  allowGaps?: boolean;
  /** Called when a stored job exists for this file but was made with a different segmentation. Default: restart. */
  onPlanMismatch?: () => Promise<'restart' | 'abort'>;
  /** Overrides settings.transcribe.model. */
  model?: string;
  glossary?: string[];
  attendees?: string[];
  /** Number of trailing utterances handed to the next segment (default 6). */
  tailCount?: number;
  temperature?: number;
  timeoutMs?: number;
  /** Per-speaker notes and next unused label in the continuation prompt (default false). */
  rosterNotes?: boolean;
  /** Speaker-rule wording for continuation segments (default 'strict'). */
  identityRule?: 'strict' | 'preferNew';
}

export interface FailedSegment {
  index: number;
  error: string;
}

export type TranscribeRecordingResult =
  | { status: 'done'; transcript: Transcript; info: AudioInfo; job: JobState }
  | { status: 'partial'; failed: FailedSegment[]; info: AudioInfo; job: JobState }
  | { status: 'cancelled'; info: AudioInfo; job: JobState }
  | { status: 'aborted'; info: AudioInfo };

type Previous = PreviousHints;

function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Recording -> transcript. Resumable: results are saved to the job after every segment, and a rerun only requests
 * segments that are still pending or failed. The audio table is always released before returning.
 */
export async function transcribeRecording(
  deps: PipelineDeps,
  source: AudioSource,
  opts: TranscribeRecordingOptions = {},
): Promise<TranscribeRecordingResult> {
  const { llm, jobs, settings } = deps;
  const emit = (stage: PipelineStage, segmentIndex = 0, segmentCount = 0) =>
    opts.onProgress?.({ stage, segmentIndex, segmentCount });

  emit('inspect');
  const info = await inspectAudio(source);
  try {
    const plan: SegmentPlan = planSegments(info, {
      maxSegmentSeconds: settings.maxSegmentSeconds,
      maxSegmentBytes: settings.maxSegmentBytes,
      overlapSeconds: settings.overlapSeconds,
    });
    const count = plan.items.length;
    emit('plan', 0, count);

    let job = await jobs.loadJob(info.fingerprint);
    if (job && !planMatches(job, plan)) {
      const choice = opts.onPlanMismatch ? await opts.onPlanMismatch() : 'restart';
      if (choice === 'abort') return { status: 'aborted', info };
      job = null;
    }
    if (!job) job = await jobs.createJob(info.fingerprint, source.name, plan);

    const model = opts.model ?? settings.transcribe.model;
    const tailCount = opts.tailCount ?? 6;
    // allowGaps accepts a failure that is already recorded as a gap instead of requesting that segment again.
    const stored = job;
    const todo = new Set(
      pendingSegments(job).filter((i) => !opts.allowGaps || stored.segments.find((s) => s.index === i)?.status !== 'failed'),
    );
    let hint: Previous | undefined; // roster + tail accumulated from earlier segments
    let contiguous = true; // false when the immediately preceding segment has no result

    for (const item of plan.items) {
      const state = job.segments.find((s) => s.index === item.index);
      if (!state) continue;
      if (!todo.has(item.index)) {
        if (state.result) {
          hint = continuityFrom(state.result, hint, tailCount, item.startSec - item.leadOverlapSec);
          contiguous = true;
        }
        continue;
      }
      if (opts.signal?.aborted) return { status: 'cancelled', info, job };
      emit('transcribe', item.index, count);

      // A missing previous segment means its tail is not adjacent audio: keep the roster, drop the tail.
      const previous: Previous | undefined = hint
        ? { speakers: hint.speakers, notes: hint.notes, tailUtterances: contiguous ? hint.tailUtterances : [] }
        : undefined;
      try {
        const segment = await readSegment(source, info, item);
        const result = await transcribeSegment(llm, segment, {
          model,
          language: settings.language,
          glossary: opts.glossary,
          attendees: opts.attendees,
          previous,
          rosterNotes: opts.rosterNotes,
          identityRule: opts.identityRule,
          temperature: opts.temperature,
          timeoutMs: opts.timeoutMs,
        });
        await jobs.saveSegmentResult(job, result);
        hint = continuityFrom(result, hint, tailCount, item.startSec - item.leadOverlapSec);
        contiguous = true;
      } catch (e) {
        await jobs.markFailed(job, item.index, errMessage(e));
        contiguous = false;
      }
    }

    const failed: FailedSegment[] = job.segments
      .filter((s) => s.status !== 'done')
      .map((s) => ({ index: s.index, error: s.error ?? 'not transcribed' }));
    if (failed.length > 0 && !opts.allowGaps) return { status: 'partial', failed, info, job };

    emit('stitch', 0, count);
    const parts: SegmentTranscript[] = job.segments.flatMap((s) => (s.status === 'done' && s.result ? [s.result] : []));
    const transcript = stitchTranscript(parts, plan, info.durationSec);
    if (!transcript.model) transcript.model = model;
    await jobs.setStitched(job, transcript);
    emit('done', 0, count);
    return { status: 'done', transcript, info, job };
  } finally {
    releaseAudio(info);
  }
}
