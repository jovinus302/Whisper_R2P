import {
  GATEWAY_MAX_SEGMENT_BYTES,
  inspectAudio,
  isFlatRecording,
  planSegments,
  quietShare,
  readSegment,
  releaseAudio,
  segmentByteLength,
  splitPlanItem,
} from '../audio';
import { GatewayError } from '../gateway/errors';
import { continuityFrom, stitchTranscript, transcribeSegment } from '../transcript';
import type { PreviousHints, TranscribedSegment } from '../transcript';
import { assessSegment, clipSeconds } from '../transcript/quality';
import { planMatches } from '../jobs/store';
import type { JobState, JobStore, JobVoice, SplitReason } from '../jobs/store';
import { applyVoiceLabels, labelsUsed, runVoice, VOICE_ALGO, type VoiceDeps, type VoicePart } from '../voice/runVoice';
import type {
  AudioInfo,
  AudioSource,
  LlmClient,
  QualityFlag,
  R2PSettings,
  SegmentPlan,
  SegmentPlanItem,
  SegmentQuality,
  SegmentTranscript,
  Transcript,
} from '../types';
import { classifySegmentFailure } from './segmentFailure';

/** Everything the pipeline needs from the outside; all injectable so tests can use fakes. */
export interface PipelineDeps {
  llm: LlmClient;
  jobs: JobStore;
  settings: R2PSettings;
  /** Speaker matching by voice (src/voice); absent = the stage never runs (tests, scripts without a model). */
  voice?: VoiceDeps;
}

export type PipelineStage = 'inspect' | 'plan' | 'transcribe' | 'speakers' | 'stitch' | 'done';

export interface PipelineProgress {
  stage: PipelineStage;
  /** Index of the segment being processed (0 outside the transcribe stage). */
  segmentIndex: number;
  /** Number of segments in the plan (0 before planning); it grows when a segment is split. */
  segmentCount: number;
  /** Why this segment is being requested again: 'retry' (same audio again) or 'split' (a smaller piece after a split). */
  note?: 'retry' | 'split';
  /** Progress of the speaker-matching stage: embedded units / units. */
  voice?: { done: number; total: number };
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
  /** Called once the job of this recording is known (new or stored). */
  onJob?: (job: JobState) => void;
  /** Awaited right after `onJob`, before the first segment is requested (must not throw). */
  beforeTranscribe?: (job: JobState) => Promise<void>;
  /**
   * True once automatic retrying of an unavailable server was given up in this run: the segment in progress stays
   * failed and the walk stops (the remaining segments would only wait and fail the same way).
   */
  outageGaveUp?: () => boolean;
  /** True once the user chose to skip the speaker-matching stage: the model's labels are kept for this job. */
  voiceSkip?: () => boolean;
  /** A message for the user about the speaker-matching stage (at most one per step; the caller de-duplicates per session). */
  onNotice?: (text: string) => void;
  /** Overrides settings.transcribe.model. */
  model?: string;
  glossary?: string[];
  attendees?: string[];
  /** Known mishearings (wrong forms of a glossary term) for the prompt. */
  misheard?: { right: string; wrong: string[] }[];
  /** Number of trailing utterances handed to the next segment (default 6). */
  tailCount?: number;
  temperature?: number;
  timeoutMs?: number;
  /** Overrides the token limit derived from the clip length (see transcriptionBudget). */
  maxTokens?: number;
  /** Per-speaker notes and next unused label in the continuation prompt (default false). */
  rosterNotes?: boolean;
  /** Speaker-rule wording for continuation segments (default 'strict'). */
  identityRule?: 'strict' | 'preferNew';
}

export interface FailedSegment {
  index: number;
  error: string;
}

/** A part of the recording whose transcript was accepted although a quality check flagged it (see transcript/quality). */
export interface SegmentWarning {
  startSec: number;
  endSec: number;
  flags: QualityFlag[];
}

export type TranscribeRecordingResult =
  | { status: 'done'; transcript: Transcript; info: AudioInfo; job: JobState; warnings?: SegmentWarning[] }
  | { status: 'partial'; failed: FailedSegment[]; info: AudioInfo; job: JobState }
  | { status: 'cancelled'; info: AudioInfo; job: JobState }
  | { status: 'aborted'; info: AudioInfo };

type Previous = PreviousHints;

function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

const clamp = (v: number, lo: number, hi: number) => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : v);

/** Code limits on the segmentation settings (the settings screen is not validated). */
const MIN_SEGMENT_SECONDS = 5;
const MAX_SEGMENT_SECONDS = 1800;
const MIN_SEGMENT_BYTES = 1_000_000;
/** Segments shorter than this are never split. */
const MIN_SPLIT_SEC = 120;
/** A segment is size/timeout/quality split at most this many times in a row (4 pieces at most). */
const MAX_SPLIT_DEPTH = 2;
/** Safety cap on chained salvage splits of one stretch of audio. */
const MAX_SALVAGE_DEPTH = 6;
/** A truncated reply is salvaged when its last utterance starts after this share of the clip. */
const SALVAGE_MIN_SHARE = 0.25;
/** Expected text (in characters per second of audio) lost for each quality flag, for scoring attempts. */
const FLAG_PENALTY_CHARS_PER_SEC = 2.5;

/**
 * Recording -> transcript. Resumable: results are saved to the job after every segment, and a rerun only requests
 * segments that are still pending or failed. The audio table is always released before returning.
 *
 * Fallbacks (the plan of a job can grow while it runs; position in `job.plan` is the segment index):
 *  - A: a request refused for its size splits that segment in half (at most two levels) and remembers a byte ceiling for
 *    the job so later large segments are split before they are sent.
 *  - B: a truncated reply keeps its good prefix and only the rest is requested again; a collapsed or unusable reply is
 *    requested once more and then split in half; a timeout splits right away. Extra audio per run is capped at the length
 *    of the recording. A result that is still flagged is kept, with a gap entry and a warning.
 */
export async function transcribeRecording(
  deps: PipelineDeps,
  source: AudioSource,
  opts: TranscribeRecordingOptions = {},
): Promise<TranscribeRecordingResult> {
  const { llm, jobs, settings } = deps;
  const emit = (stage: PipelineStage, segmentIndex = 0, segmentCount = 0, note?: PipelineProgress['note'], voice?: PipelineProgress['voice']) =>
    opts.onProgress?.({ stage, segmentIndex, segmentCount, ...(note ? { note } : {}), ...(voice ? { voice } : {}) });

  emit('inspect');
  const info = await inspectAudio(source);
  try {
    const plan: SegmentPlan = planSegments(info, {
      maxSegmentSeconds: clamp(settings.maxSegmentSeconds, MIN_SEGMENT_SECONDS, MAX_SEGMENT_SECONDS),
      maxSegmentBytes: clamp(settings.maxSegmentBytes, MIN_SEGMENT_BYTES, GATEWAY_MAX_SEGMENT_BYTES),
      overlapSeconds: settings.overlapSeconds,
    });
    emit('plan', 0, plan.items.length);

    let job = await jobs.loadJob(info.fingerprint);
    if (job && !planMatches(job, plan)) {
      const choice = opts.onPlanMismatch ? await opts.onPlanMismatch() : 'restart';
      if (choice === 'abort') return { status: 'aborted', info };
      job = null;
    }
    if (!job) job = await jobs.createJob(info.fingerprint, source.name, plan);
    opts.onJob?.(job);
    await opts.beforeTranscribe?.(job);

    // Speaker matching by voice: make sure the model files are usable BEFORE the long transcription (a download may ask).
    const voiceMode = settings.voiceSpeakers ?? 'auto';
    const voiceDeps = voiceMode === 'off' ? undefined : deps.voice;
    let prep: ReturnType<VoiceDeps['prepare']> | null = null;
    const getPrep = (): NonNullable<typeof prep> => (prep ??= voiceDeps!.prepare());
    let prepNoticed = false;
    const noticePrep = (r: Awaited<ReturnType<VoiceDeps['prepare']>>): void => {
      if (r.ok || prepNoticed) return;
      prepNoticed = true;
      if (r.reason !== 'declined') opts.onNotice?.(r.message ?? NOTICE_NO_MODEL);
    };
    if (voiceDeps && (voiceMode === 'always' || job.plan.items.length >= 2) && !voiceReusable(job.voice, voiceDeps)) {
      noticePrep(await getPrep());
    }

    const model = opts.model ?? settings.transcribe.model;
    const tailCount = opts.tailCount ?? 6;
    const flat = isFlatRecording(info);
    let hint: Previous | undefined; // roster + tail accumulated from earlier segments
    let contiguous = true; // false when the immediately preceding segment has no result
    let extraAudioSec = 0; // audio requested again in this run, capped at one more recording
    const canSpend = (sec: number) => extraAudioSec + sec <= info.durationSec;
    let note: PipelineProgress['note'];

    // Forward-only walk over the live plan: a split replaces the item at `pos`, so the same position is visited again.
    for (let pos = 0; pos < job.plan.items.length; pos++) {
      const item = job.plan.items[pos];
      const state = job.segments[pos];
      if (!state) continue;
      // allowGaps accepts a failure that is already recorded as a gap instead of requesting that segment again.
      const todo = state.status === 'pending' || (state.status === 'failed' && !opts.allowGaps);
      if (!todo) {
        if (state.result) {
          hint = continuityFrom(state.result, hint, tailCount, item.startSec - item.leadOverlapSec);
          contiguous = true;
        }
        continue;
      }
      if (opts.signal?.aborted) return { status: 'cancelled', info, job };
      if (opts.outageGaveUp?.()) break;
      emit('transcribe', pos, job.plan.items.length, note);
      note = undefined;

      const depth = item.splitDepth ?? 0;
      const len = item.endSec - item.startSec;
      const clip = clipSeconds(item);
      const offset = item.startSec - item.leadOverlapSec;
      const splitAllowed = len >= MIN_SPLIT_SEC && depth < MAX_SPLIT_DEPTH;
      const reasonSoFar = state.splitFrom?.reason;
      const qualitySplitAllowed = splitAllowed && reasonSoFar !== 'quality' && reasonSoFar !== 'timeout';

      const halve = async (reason: SplitReason): Promise<boolean> => {
        const subs = splitPlanItem(info, item, [item.startSec + len / 2], settings.overlapSeconds, Math.min(30, len / 8));
        if (subs.length < 2) return false;
        await jobs.splitSegment(job!, item.index, subs, reason);
        await jobs.noteHistory(job!, pos, `split:${reason}`);
        note = 'split';
        return true;
      };

      // Fallback A, pre-split: do not upload what is known to be refused.
      if (splitAllowed && job.learnedMaxBytes !== undefined && segmentByteLength(info, item) > job.learnedMaxBytes) {
        if (await halve('size')) {
          pos--;
          continue;
        }
      }

      // A missing previous segment means its tail is not adjacent audio: keep the roster, drop the tail.
      const previous: Previous | undefined = hint
        ? { speakers: hint.speakers, notes: hint.notes, tailUtterances: contiguous ? hint.tailUtterances : [] }
        : undefined;

      const assess = (r: TranscribedSegment): SegmentQuality => {
        const us = r.utterances;
        const lastGlobal = us.length > 0 ? offset + Math.max(...us.map((u) => u.startSec)) : item.startSec;
        const tailQuiet = !flat && quietShare(info, lastGlobal + 15, item.endSec) >= 0.7;
        const clipQuiet = !flat && quietShare(info, item.startSec, item.endSec) >= 0.7;
        return assessSegment(r, item, { tailQuiet, clipQuiet, flat });
      };

      interface Attempt {
        result?: TranscribedSegment;
        quality?: SegmentQuality;
        error?: unknown;
        bytes?: number;
      }
      const attempt = async (): Promise<Attempt> => {
        let bytes: number | undefined;
        try {
          const segment = await readSegment(source, info, item);
          bytes = segment.bytes.length;
          const result = await transcribeSegment(llm, segment, {
            model,
            language: settings.language,
            glossary: opts.glossary,
            attendees: opts.attendees,
            misheard: opts.misheard,
            previous,
            rosterNotes: opts.rosterNotes,
            identityRule: opts.identityRule,
            temperature: opts.temperature,
            timeoutMs: opts.timeoutMs,
            maxTokens: opts.maxTokens,
          });
          return { result, quality: assess(result), bytes };
        } catch (e) {
          return { error: e, bytes };
        }
      };
      const accept = async (r: TranscribedSegment, q: SegmentQuality): Promise<void> => {
        await jobs.saveSegmentResult(job!, { ...r, quality: q });
        if (q.flags.length > 0) await jobs.noteHistory(job!, pos, 'accepted-flagged', q.flags);
        hint = continuityFrom(r, hint, tailCount, offset);
        contiguous = true;
      };
      const fail = async (message: string): Promise<void> => {
        await jobs.markFailed(job!, pos, message);
        contiguous = false;
      };

      const first = await attempt();

      if (first.error !== undefined) {
        const { kind } = classifySegmentFailure(first.error);
        if (kind === 'size') {
          // Fallback A: halve; remember what size was refused so later segments are split before they are sent.
          if (splitAllowed) {
            // Only a real 413 says anything about the size limit; a message-matched refusal may split but teaches no ceiling.
            if (first.error instanceof GatewayError && first.error.kind === 'too_large') {
              await jobs.setLearnedMaxBytes(job, 0.8 * (first.bytes ?? segmentByteLength(info, item)));
            }
            if (await halve('size')) {
              pos--;
              continue;
            }
          }
          await fail(first.error instanceof GatewayError ? first.error.userMessage : errMessage(first.error));
          continue;
        }
        if (kind === 'timeout') {
          if (qualitySplitAllowed && canSpend(clip) && (await halve('timeout'))) {
            extraAudioSec += clip;
            pos--;
            continue;
          }
          await fail(errMessage(first.error));
          continue;
        }
        if (kind === 'fatal') {
          await fail(errMessage(first.error));
          continue;
        }
        // 'reply' / 'truncated' without any text: handled with the collapsed case below
      }

      if (first.result && first.quality && first.quality.flags.length === 0) {
        await accept(first.result, first.quality);
        continue;
      }

      // Fallback B, salvage: a truncated reply with a usable prefix keeps it, only the rest is requested again.
      if (first.result && first.quality && first.quality.flags.includes('truncated') && !first.quality.flags.includes('collapsed')) {
        const us = first.result.utterances;
        const lastLocal = us.length > 0 ? Math.max(...us.map((u) => u.startSec)) : 0;
        const usable = us.length > 0 && (lastLocal >= SALVAGE_MIN_SHARE * clip || (first.result.finishReason === 'length' && lastLocal >= 30));
        if (usable && depth < MAX_SALVAGE_DEPTH) {
          const subs = splitPlanItem(info, item, [offset + lastLocal - 10], settings.overlapSeconds, 10);
          if (subs.length >= 2) {
            const cutSec = subs[1].startSec;
            const extra = item.endSec - cutSec + subs[1].leadOverlapSec;
            if (canSpend(extra)) {
              const keep: SegmentTranscript = {
                ...first.result,
                utterances: us.filter((u) => offset + u.startSec < cutSec),
                quality: { ...first.quality, flags: [] },
              };
              await jobs.splitSegment(job, item.index, subs, 'salvage', keep);
              await jobs.noteHistory(job, pos, 'salvage', first.quality.flags);
              extraAudioSec += extra;
              note = 'split';
              pos--;
              continue;
            }
          }
        }
      }

      // Fallback B, collapsed / unusable: one more try with the same hints, then halves.
      const attempts: Attempt[] = [first];
      if (canSpend(clip)) {
        extraAudioSec += clip;
        await jobs.noteHistory(job, pos, 'retry', first.quality?.flags);
        emit('transcribe', pos, job.plan.items.length, 'retry');
        attempts.push(await attempt());
      }
      const scored = attempts
        .filter((a): a is Attempt & { result: TranscribedSegment; quality: SegmentQuality } => !!a.result && !!a.quality)
        .map((a) => ({
          a,
          score: a.result.utterances.reduce((n, u) => n + u.text.length, 0) - a.quality.flags.length * FLAG_PENALTY_CHARS_PER_SEC * clip,
        }))
        .sort((x, y) => y.score - x.score);
      const best = scored[0]?.a;
      if (best && best.quality.flags.length === 0) {
        await accept(best.result, best.quality);
        continue;
      }
      if (qualitySplitAllowed && canSpend(clip) && (await halve('quality'))) {
        extraAudioSec += clip;
        pos--;
        continue;
      }
      if (best) {
        await accept(best.result, best.quality);
        continue;
      }
      const lastError = [...attempts].reverse().find((a) => a.error !== undefined)?.error;
      await fail(errMessage(lastError));
    }

    const failed: FailedSegment[] = job.segments
      .filter((s) => s.status !== 'done')
      .map((s) => ({ index: s.index, error: s.error ?? 'not transcribed' }));
    if (failed.length > 0 && !opts.allowGaps) return { status: 'partial', failed, info, job };

    let voiceLabels: (string | null)[][] | undefined;
    if (voiceDeps) {
      const done: VoicePart[] = job.segments.flatMap((s, pos) =>
        s.status === 'done' && s.result ? [{ pos, item: job.plan.items[pos], utterances: s.result.utterances }] : [],
      );
      if (labelsUsed(done) >= 2 && (voiceMode === 'always' || done.length >= 2)) {
        const jv = job.voice;
        if (!voiceReusable(jv, voiceDeps)) {
          const prepared = await getPrep();
          noticePrep(prepared);
          const outcome = await voiceStage(voiceDeps, prepared, source, info, done, opts, (p) =>
            emit('speakers', 0, job!.plan.items.length, undefined, p),
          );
          if (outcome === 'cancelled') return { status: 'cancelled', info, job };
          await jobs.setVoice(job, outcome);
          if (outcome.status === 'failed') opts.onNotice?.(NOTICE_FAILED);
        }
        if (job.voice?.status === 'applied') voiceLabels = job.voice.labels;
      }
    }

    emit('stitch', 0, job.plan.items.length);
    const parts: SegmentTranscript[] = voiceLabels
      ? applyVoiceLabels(
          job.segments.flatMap((s, pos) => (s.status === 'done' && s.result ? [{ part: s.result, pos }] : [])),
          voiceLabels,
        )
      : job.segments.flatMap((s) => (s.status === 'done' && s.result ? [s.result] : []));
    const transcript = stitchTranscript(parts, job.plan, info.durationSec);
    if (!transcript.model) transcript.model = model;
    const warnings = flaggedParts(job, transcript);
    await jobs.setStitched(job, transcript);
    emit('done', 0, job.plan.items.length);
    return { status: 'done', transcript, info, job, ...(warnings.length > 0 ? { warnings } : {}) };
  } finally {
    releaseAudio(info);
  }
}

export const NOTICE_NO_MODEL = '목소리 모델 파일이 없어 전사 결과의 화자 표시를 그대로 사용합니다.';
export const NOTICE_FAILED = '목소리로 화자를 맞추지 못해 전사 결과의 화자 표시를 그대로 사용합니다.';

/** Stored labels are valid for the same algorithm and model; a missing model or a failure is tried again. */
function voiceReusable(v: JobVoice | undefined, deps: VoiceDeps): boolean {
  if (!v || v.algo !== VOICE_ALGO || v.model !== deps.modelId) return false;
  if (v.status === 'failed') return false;
  if (v.status === 'skipped' && v.reason?.startsWith('assets:')) return false;
  return true;
}

type VoiceStored = Omit<JobVoice, 'at' | 'v'>;

/** Runs the stage; returns what to store in job.voice, or 'cancelled' (nothing is stored). */
async function voiceStage(
  voice: VoiceDeps,
  prepared: Awaited<ReturnType<VoiceDeps['prepare']>>,
  source: AudioSource,
  info: AudioInfo,
  parts: VoicePart[],
  opts: TranscribeRecordingOptions,
  progress: (p: { done: number; total: number }) => void,
): Promise<VoiceStored | 'cancelled'> {
  const base = { algo: VOICE_ALGO, model: voice.modelId };
  if (!prepared.ok) return { ...base, status: 'skipped', reason: `assets:${prepared.reason}` };
  if (opts.signal?.aborted) return 'cancelled';
  if (opts.voiceSkip?.()) return { ...base, status: 'skipped', reason: 'user' };
  progress({ done: 0, total: 0 });
  let embedder;
  try {
    embedder = await voice.load();
  } catch (e) {
    return { ...base, status: 'failed', reason: errMessage(e) };
  }
  try {
    const r = await runVoice(parts, {
      embedder,
      pcm: voice.pcm(source, info),
      cancelled: () => opts.signal?.aborted === true,
      skipped: opts.voiceSkip,
      onProgress: (done, total) => progress({ done, total }),
    });
    if (r.status === 'cancelled') return 'cancelled';
    return { ...base, status: r.status, ...(r.reason ? { reason: r.reason } : {}), ...(r.labels ? { labels: r.labels } : {}), ...(r.stats ? { stats: r.stats } : {}) };
  } catch (e) {
    return { ...base, status: 'failed', reason: errMessage(e) };
  } finally {
    embedder.dispose();
  }
}

const GAP_TRUNCATED = '이 구간의 전사가 중간에 끊겼을 수 있습니다';
const GAP_COLLAPSED = '이 구간의 전사 형식이 깨져 일부가 빠졌을 수 있습니다';
const GAP_REPEATED = '이 구간의 전사에 같은 말이 반복됐을 수 있습니다';

/** Adds a gap entry for every accepted-but-flagged segment and returns the matching warnings. */
function flaggedParts(job: JobState, transcript: Transcript): SegmentWarning[] {
  const warnings: SegmentWarning[] = [];
  for (const s of job.segments) {
    const flags = s.status === 'done' ? s.result?.quality?.flags : undefined;
    const item: SegmentPlanItem | undefined = job.plan.items[s.index];
    if (!s.result || !flags || flags.length === 0 || !item) continue;
    const us = s.result.utterances;
    const lastGlobal = us.length > 0 ? item.startSec - item.leadOverlapSec + Math.max(...us.map((u) => u.startSec)) : item.startSec;
    let from = item.endSec;
    if (flags.includes('collapsed')) {
      from = item.startSec;
      transcript.gaps.push({ startSec: item.startSec, endSec: item.endSec, reason: GAP_COLLAPSED });
    }
    if (flags.includes('repeated')) {
      from = Math.min(from, item.startSec);
      transcript.gaps.push({ startSec: item.startSec, endSec: item.endSec, reason: GAP_REPEATED });
    }
    if (flags.includes('truncated')) {
      const start = Math.min(Math.max(lastGlobal, item.startSec), item.endSec);
      from = Math.min(from, start);
      transcript.gaps.push({ startSec: start, endSec: item.endSec, reason: GAP_TRUNCATED });
    }
    warnings.push({ startSec: from, endSec: item.endSec, flags: [...flags] });
  }
  transcript.gaps.sort((a, b) => a.startSec - b.startSec);
  return warnings;
}
