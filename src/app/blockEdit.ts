/**
 * Block edits of a transcript note: split one block into several ("나누기") and merge a block into the one above.
 * Both rewrite only that block's lines in place (see `splitTranscriptBlock` / `mergeTranscriptBlocks`).
 * A split is a partial speaker change (same follow-ups as `reassignSpeaker`'s partial scopes); a merge is not.
 */
import { interpolateStarts } from '../transcript/splitBlock';
import type { Transcript, Utterance } from '../types';
import {
  InvalidInputError,
  SPEAKER_LABEL_RE,
  ensurePeopleStubs,
  mergeTranscriptBlocks,
  normalizeRoot,
  normalizeSpeakerName,
  parseTranscriptNote,
  revertBlockEdit,
  setSummaryStale,
  splitTranscriptBlock,
  type BlockEdit,
} from '../vault';
import { meetingOpBusy, serialMeetingOp } from './assignProject';
import { notesConfig, type AppDeps } from './deps';
import { loadMeeting } from './meeting';
import { markSummaryStale, syncReviewSpeakers } from './speakers';
import type { LoadedDoc } from './transcriptWrite';

const STALE = '전사 노트가 바뀌었습니다. 화면을 새로고침한 뒤 다시 시도해 주세요.';
const UNDO_STALE = '그 사이 전사가 바뀌어 되돌릴 수 없습니다.';
const BUSY = '다른 작업이 진행 중입니다. 끝난 뒤 다시 시도해 주세요.';

export interface BlockUndo {
  /** Exact bytes replaced / replacing (`revertBlockEdit`). */
  before: string;
  after: string;
  /** Index of the first block touched and how many blocks the edit left in its place. */
  index: number;
  count: number;
  /** Speaker of the original block (a split) – the new parts go back to it. */
  from: string;
  /** The split itself set `summary_stale`: undoing it clears the flag again. */
  clearStale?: boolean;
}

export interface SplitPartSpec {
  /** Speaker of the part (the first part must keep the block's speaker). */
  speaker: string;
  lines: string[];
}
export interface SplitBlockInput {
  index: number;
  label: string;
  startSec: number;
  parts: SplitPartSpec[];
}
export interface BlockEditResult {
  written: string[];
  warnings: string[];
  peopleCreated: string[];
  undo: BlockUndo;
  /** The note was flagged `summary_stale: speakers`. */
  summaryStale: boolean;
  /** At least one new part has another speaker than the original block (a partial speaker change). */
  speakersChanged: boolean;
  /** Start seconds of the resulting blocks (split only). */
  starts: number[];
}

const flat = (s: string): string => s.replace(/\s+/g, ' ').trim();

async function readTranscriptRaw(deps: AppDeps, doc: LoadedDoc): Promise<string> {
  if (!doc.transcriptPath) throw new InvalidInputError('전사 노트를 찾을 수 없습니다.');
  const raw = await deps.vault.read(doc.transcriptPath);
  if (raw === null) throw new InvalidInputError('전사 노트를 찾을 수 없습니다.');
  return raw;
}

export interface BlockSpan {
  /** Index of the first block of the span in the note AFTER the split. */
  index: number;
  count: number;
  /** Speaker of the original block. */
  from: string;
}

/**
 * Review rows (per utterance: start, speaker before, speaker after) of splits, over the utterance list of the note
 * AFTER the split: each span covers the parts of one split block; `to` = the speaker of each part in the direction asked.
 */
function spanRows(post: readonly Utterance[], spans: readonly BlockSpan[], direction: 'split' | 'undo'): { startSec: number; before: string | null; after: string | null }[] {
  return post.map((u, i) => {
    const sp = spans.find((x) => i >= x.index && i < x.index + x.count);
    if (!sp) return { startSec: u.startSec, before: u.speaker, after: u.speaker };
    return direction === 'split' ? { startSec: u.startSec, before: sp.from, after: u.speaker } : { startSec: u.startSec, before: u.speaker, after: sp.from };
  });
}

function splitRows(post: readonly Utterance[], k: number, n: number, from: string, direction: 'split' | 'undo'): { startSec: number; before: string | null; after: string | null }[] {
  return spanRows(post, [{ index: k, count: n, from }], direction);
}

/**
 * Validates `input` against the transcript and computes the speakers (part 0 keeps the block's speaker) and the start
 * seconds of the parts. Throws `InvalidInputError` when the block changed, a part is empty or the span is too short.
 */
function prepareSplit(transcript: Transcript, input: SplitBlockInput): { speakers: string[]; starts: number[] } {
  const u = transcript.utterances[input.index];
  if (!u || u.speaker !== input.label || u.startSec !== input.startSec) throw new InvalidInputError(STALE);
  if (input.parts.length < 2) throw new InvalidInputError('나눌 위치를 골라 주세요.');
  if (input.parts.some((p) => p.lines.length === 0 || p.lines.every((l) => l.trim() === ''))) throw new InvalidInputError('비어 있는 부분이 있습니다.');
  if (flat(input.parts.flatMap((p) => p.lines).join(' ')) !== flat(u.text)) throw new InvalidInputError(STALE);
  const speakers = input.parts.map((p, i) => (i === 0 ? u.speaker! : normalizeSpeakerName(p.speaker)));
  if (speakers.some((s) => s === '')) throw new InvalidInputError('화자 이름이 비어 있습니다.');
  const next = transcript.utterances[input.index + 1]?.startSec ?? (transcript.durationSec > u.startSec ? transcript.durationSec : null);
  const chars = input.parts.map((p) => Array.from(p.lines.join(' ')).length);
  const starts = interpolateStarts(u.startSec, next, chars);
  if (!starts) throw new InvalidInputError('구간이 너무 짧아 이만큼 나눌 수 없습니다.');
  return { speakers, starts };
}

/** Splits one block (one utterance row) into `parts`; timestamps of later parts are interpolated by character offset. */
export async function splitBlock(deps: AppDeps, meetingPath: string, input: SplitBlockInput): Promise<BlockEditResult> {
  if (meetingOpBusy()) throw new InvalidInputError(BUSY);
  return serialMeetingOp(async () => {
    const { doc, transcript } = await loadMeeting(deps, meetingPath);
    if (!transcript || !doc.transcriptPath) throw new InvalidInputError('전사 노트를 찾을 수 없습니다.');
    const { speakers, starts } = prepareSplit(transcript, input);
    const u = transcript.utterances[input.index];
    const raw = await readTranscriptRaw(deps, doc);
    const edit = splitTranscriptBlock(
      raw,
      transcript.utterances.map((x) => x.speaker),
      input.index,
      input.parts.map((p, i) => ({ speaker: speakers[i], startSec: i === 0 ? null : starts[i], lines: p.lines })),
    );
    if (!edit) throw new InvalidInputError(STALE);
    await deps.vault.write(doc.transcriptPath, edit.text);

    const written = [doc.transcriptPath];
    const warnings: string[] = [];
    const speakersChanged = speakers.some((s) => s !== u.speaker);
    let peopleCreated: string[] = [];
    let stale = false;
    if (speakersChanged) {
      const stubs = await ensurePeopleStubs(deps.vault, normalizeRoot(notesConfig(deps.settings).rootFolder), speakers.filter((s) => !SPEAKER_LABEL_RE.test(s)), deps.now());
      peopleCreated = stubs.created;
      const m = await markSummaryStale(deps, meetingPath);
      stale = m.written.length > 0;
      written.push(...m.written);
      if (m.warning) warnings.push(m.warning);
      const post = parseTranscriptNote(edit.text).utterances;
      const rv = await syncReviewSpeakers(deps, doc.name, transcriptWith(transcript, post), post.map((x) => x.speaker), splitRows(post, input.index, input.parts.length, u.speaker!, 'split'));
      for (const w of rv.written) if (!written.includes(w)) written.push(w);
      warnings.push(...rv.warnings);
    }
    return {
      written,
      warnings,
      peopleCreated,
      undo: { before: edit.before, after: edit.after, index: input.index, count: input.parts.length, from: u.speaker!, ...(stale ? { clearStale: true } : {}) },
      summaryStale: stale,
      speakersChanged,
      starts,
    };
  });
}

export interface BatchUndo {
  /** Edits in the order they were applied (undone in reverse). */
  edits: { before: string; after: string }[];
  /** Spans of the split blocks in the note after the batch. */
  spans: BlockSpan[];
  clearStale?: true;
}
export interface BatchSplitResult {
  written: string[];
  warnings: string[];
  peopleCreated: string[];
  applied: number;
  /** Transcript block indices that were applied (the rest of the items were skipped as stale). */
  appliedIndices: number[];
  /** Items whose block changed meanwhile (not applied). */
  skipped: number;
  summaryStale: boolean;
  speakersChanged: boolean;
  undo: BatchUndo;
}

/**
 * Splits several blocks in ONE write (one stale mark, one undo). Items refer to the transcript as it was shown; a
 * block that changed meanwhile is skipped. Throws when no item can be applied.
 */
export async function splitBlocks(deps: AppDeps, meetingPath: string, items: SplitBlockInput[]): Promise<BatchSplitResult> {
  if (meetingOpBusy()) throw new InvalidInputError(BUSY);
  return serialMeetingOp(async () => {
    const { doc, transcript } = await loadMeeting(deps, meetingPath);
    if (!transcript || !doc.transcriptPath) throw new InvalidInputError('전사 노트를 찾을 수 없습니다.');
    const raw = await readTranscriptRaw(deps, doc);
    const from = transcript.utterances.map((x) => x.speaker);
    let text = raw;
    let skipped = 0;
    const edits: { before: string; after: string }[] = [];
    const done: { index: number; count: number; label: string; speakers: string[] }[] = [];
    const seen = new Set<number>();
    for (const item of [...items].sort((a, b) => b.index - a.index)) {
      if (seen.has(item.index)) {
        skipped += 1;
        continue;
      }
      seen.add(item.index);
      let prep: { speakers: string[]; starts: number[] };
      try {
        prep = prepareSplit(transcript, item);
      } catch (e) {
        if (!(e instanceof InvalidInputError)) throw e;
        skipped += 1;
        continue;
      }
      const edit = splitTranscriptBlock(
        text,
        from,
        item.index,
        item.parts.map((p, i) => ({ speaker: prep.speakers[i], startSec: i === 0 ? null : prep.starts[i], lines: p.lines })),
      );
      if (!edit) {
        skipped += 1;
        continue;
      }
      text = edit.text;
      from.splice(item.index, 1, ...prep.speakers);
      edits.push({ before: edit.before, after: edit.after });
      done.push({ index: item.index, count: prep.speakers.length, label: item.label, speakers: prep.speakers });
    }
    if (done.length === 0) throw new InvalidInputError(STALE);
    await deps.vault.write(doc.transcriptPath, text);

    const asc = [...done].sort((a, b) => a.index - b.index);
    let shift = 0;
    const spans: BlockSpan[] = asc.map((d) => {
      const span = { index: d.index + shift, count: d.count, from: d.label };
      shift += d.count - 1;
      return span;
    });
    const written = [doc.transcriptPath];
    const warnings: string[] = [];
    const speakersChanged = done.some((d) => d.speakers.some((s) => s !== d.label));
    let peopleCreated: string[] = [];
    let stale = false;
    if (speakersChanged) {
      const names = [...new Set(done.flatMap((d) => d.speakers))].filter((s) => !SPEAKER_LABEL_RE.test(s));
      const stubs = await ensurePeopleStubs(deps.vault, normalizeRoot(notesConfig(deps.settings).rootFolder), names, deps.now());
      peopleCreated = stubs.created;
      const m = await markSummaryStale(deps, meetingPath);
      stale = m.written.length > 0;
      written.push(...m.written);
      if (m.warning) warnings.push(m.warning);
      const post = parseTranscriptNote(text).utterances;
      const rv = await syncReviewSpeakers(deps, doc.name, transcriptWith(transcript, post), post.map((x) => x.speaker), spanRows(post, spans, 'split'));
      for (const w of rv.written) if (!written.includes(w)) written.push(w);
      warnings.push(...rv.warnings);
    }
    return {
      written,
      warnings,
      peopleCreated,
      applied: done.length,
      appliedIndices: done.map((d) => d.index),
      skipped,
      summaryStale: stale,
      speakersChanged,
      undo: { edits, spans, ...(stale ? { clearStale: true as const } : {}) },
    };
  });
}

/** Reverts a `splitBlocks` batch as a whole; throws (writing nothing) when any edit cannot be found any more. */
export async function undoBlockEdits(deps: AppDeps, meetingPath: string, undo: BatchUndo): Promise<{ written: string[] }> {
  if (meetingOpBusy()) throw new InvalidInputError(BUSY);
  return serialMeetingOp(async () => {
    const { doc, transcript } = await loadMeeting(deps, meetingPath);
    if (!transcript || !doc.transcriptPath) throw new InvalidInputError('전사 노트를 찾을 수 없습니다.');
    let text = await readTranscriptRaw(deps, doc);
    for (let i = undo.edits.length - 1; i >= 0; i--) {
      const next = revertBlockEdit(text, undo.edits[i]);
      if (next === null) throw new InvalidInputError(UNDO_STALE);
      text = next;
    }
    await deps.vault.write(doc.transcriptPath, text);
    const written = [doc.transcriptPath];
    const post = transcript.utterances;
    const rv = await syncReviewSpeakers(deps, doc.name, transcript, post.map((x) => x.speaker), spanRows(post, undo.spans, 'undo'));
    for (const w of rv.written) if (!written.includes(w)) written.push(w);
    if (undo.clearStale) {
      try {
        written.push(...(await setSummaryStale(deps.vault, meetingPath, null)).written);
      } catch {
        /* the transcript is reverted; a leftover flag only shows the banner */
      }
    }
    return { written };
  });
}

function transcriptWith(t: Transcript, utterances: Utterance[]): Transcript {
  return { ...t, utterances };
}

/** Merges the block at `index` into the one above (same speaker). No speaker changes, so nothing else is touched. */
export async function mergeBlockUp(deps: AppDeps, meetingPath: string, input: { index: number; label: string; startSec: number }): Promise<{ written: string[]; undo: BlockUndo }> {
  if (meetingOpBusy()) throw new InvalidInputError(BUSY);
  return serialMeetingOp(async () => {
    const { doc, transcript } = await loadMeeting(deps, meetingPath);
    if (!transcript || !doc.transcriptPath) throw new InvalidInputError('전사 노트를 찾을 수 없습니다.');
    const u = transcript.utterances[input.index];
    const prev = transcript.utterances[input.index - 1];
    if (!u || u.speaker !== input.label || u.startSec !== input.startSec) throw new InvalidInputError(STALE);
    if (!prev || prev.speaker !== u.speaker) throw new InvalidInputError('위 구간과 화자가 달라 합칠 수 없습니다.');
    const raw = await readTranscriptRaw(deps, doc);
    const edit: BlockEdit | null = mergeTranscriptBlocks(
      raw,
      transcript.utterances.map((x) => x.speaker),
      input.index,
    );
    if (!edit) throw new InvalidInputError(STALE);
    await deps.vault.write(doc.transcriptPath, edit.text);
    return { written: [doc.transcriptPath], undo: { before: edit.before, after: edit.after, index: input.index - 1, count: 1, from: u.speaker! } };
  });
}

/** Reverts a `splitBlock` or `mergeBlockUp` (People stubs are kept). */
export async function undoBlockEdit(deps: AppDeps, meetingPath: string, undo: BlockUndo): Promise<{ written: string[] }> {
  if (meetingOpBusy()) throw new InvalidInputError(BUSY);
  return serialMeetingOp(async () => {
    const { doc, transcript } = await loadMeeting(deps, meetingPath);
    if (!transcript || !doc.transcriptPath) throw new InvalidInputError('전사 노트를 찾을 수 없습니다.');
    const raw = await readTranscriptRaw(deps, doc);
    const next = revertBlockEdit(raw, undo);
    if (next === null) throw new InvalidInputError(UNDO_STALE);
    await deps.vault.write(doc.transcriptPath, next);
    const written = [doc.transcriptPath];
    if (undo.count > 1) {
      const post = transcript.utterances;
      const rv = await syncReviewSpeakers(deps, doc.name, transcript, post.map((x) => x.speaker), splitRows(post, undo.index, undo.count, undo.from, 'undo'));
      for (const w of rv.written) if (!written.includes(w)) written.push(w);
    }
    if (undo.clearStale) {
      try {
        written.push(...(await setSummaryStale(deps.vault, meetingPath, null)).written);
      } catch {
        /* the transcript is reverted; a leftover flag only shows the banner */
      }
    }
    return { written };
  });
}
