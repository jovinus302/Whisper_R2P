import { renameSpeakersInMeetingNotes } from '../context';
import { renameSpeakers } from '../transcript';
import type { Transcript } from '../types';
import {
  InvalidInputError,
  NotesError,
  SPEAKER_LABEL_RE,
  ensurePeopleStubs,
  normalizeRoot,
  normalizeSpeakerName,
  renameMeetingAttendees,
  setSummaryStale,
} from '../vault';
import { renameSpeakersInReview, syncSignalSpeakers } from '../review/store';
import { notesConfig, type AppDeps } from './deps';
import { loadMeeting } from './meeting';
import { reRuleMeetingKind } from './meetingKind';
import { trashOrphanStubs } from './people';
import { writeTranscriptSpeakers, type LoadedDoc } from './transcriptWrite';

export { normalizeSpeakerName } from '../vault';

const STALE = '전사 노트가 바뀌었습니다. 화면을 새로고침한 뒤 다시 시도해 주세요.';

export interface SpeakerInfo {
  label: string;
  utterances: number;
  /** A few of the longest utterances, with timestamps, to help recognise who this is. */
  samples: { startSec: number; text: string }[];
}

/** Speaker labels of a transcript with sample utterances (null speakers are skipped). Ordered by first appearance. */
export function listSpeakers(t: Transcript, sampleCount = 2): SpeakerInfo[] {
  const by = new Map<string, Transcript['utterances']>();
  for (const u of t.utterances) {
    if (!u.speaker) continue;
    const arr = by.get(u.speaker) ?? [];
    arr.push(u);
    by.set(u.speaker, arr);
  }
  const out: SpeakerInfo[] = [];
  for (const [label, list] of by) {
    const samples = [...list]
      .filter((u) => u.text.trim().length >= 8)
      .sort((a, b) => b.text.length - a.text.length)
      .slice(0, sampleCount)
      .sort((a, b) => a.startSec - b.startSec)
      .map((u) => ({ startSec: u.startSec, text: u.text.length > 120 ? `${u.text.slice(0, 120)}…` : u.text }));
    out.push({ label, utterances: list.length, samples });
  }
  return out;
}

export async function loadSpeakers(deps: AppDeps, meetingPath: string): Promise<SpeakerInfo[]> {
  const { transcript } = await loadMeeting(deps, meetingPath);
  if (!transcript) throw new InvalidInputError('전사 노트를 찾을 수 없습니다.');
  return listSpeakers(transcript);
}

export interface AssignSpeakersResult {
  renamed: Record<string, string>;
  written: string[];
  peopleCreated: string[];
  /** Untouched People stubs of the old names that no meeting uses any more (moved to the trash). */
  peopleTrashed: string[];
  /** Non-fatal problems (e.g. the summary/project notes could not be updated). */
  warnings: string[];
}

/**
 * Replaces speaker labels in the transcript note (turn granularity is preserved) and creates People stubs for the
 * new real names. The same labels are then corrected inside the managed blocks of the summary note and the project
 * context (see `renameSpeakersInMeetingNotes`); a failure there is reported as a warning, the transcript stays renamed.
 */
export async function assignSpeakers(
  deps: AppDeps,
  meetingPath: string,
  names: Record<string, string>,
): Promise<AssignSpeakersResult> {
  const map: Record<string, string> = {};
  for (const [label, raw] of Object.entries(names)) {
    const name = normalizeSpeakerName(raw);
    if (name !== '' && name !== label) map[label] = name;
  }
  if (Object.keys(map).length === 0) return { renamed: {}, written: [], peopleCreated: [], peopleTrashed: [], warnings: [] };

  const { doc, transcript } = await loadMeeting(deps, meetingPath);
  if (!transcript || !doc.transcriptPath) throw new InvalidInputError('전사 노트를 찾을 수 없습니다.');
  const known = new Set(transcript.utterances.map((u) => u.speaker));
  for (const label of Object.keys(map)) {
    if (!known.has(label)) throw new InvalidInputError(`전사에 없는 화자입니다: ${label}`);
  }

  // transcript first (stale check), then the notes; People stubs are created after the transcript write succeeded
  const w = await renameWholeNow(deps, meetingPath, doc, transcript, map);
  const stubs = await ensurePeopleStubs(deps.vault, normalizeRoot(notesConfig(deps.settings).rootFolder), Object.values(map), deps.now());
  const written = w.written;
  const warnings = w.warnings;
  let peopleTrashed: string[] = [];
  try {
    const old = Object.keys(map).filter((l) => !SPEAKER_LABEL_RE.test(l.trim()));
    const c = await trashOrphanStubs(deps, old, Object.values(map));
    peopleTrashed = c.trashed;
    warnings.push(...c.warnings);
  } catch {
    warnings.push('쓰지 않는 인물 노트를 정리하지 못했습니다.');
  }
  return { renamed: map, written, peopleCreated: stubs.created, peopleTrashed, warnings };
}

/**
 * The shared core of a whole-meeting rename: transcript headers in place (only when some utterance speaker is in
 * `map`), then the summary/project notes, then the attendees. Names in `map` must be normalised. Calls no serial op.
 */
export async function renameWholeNow(
  deps: AppDeps,
  meetingPath: string,
  doc: LoadedDoc,
  transcript: Transcript | null,
  map: Record<string, string>,
): Promise<{ written: string[]; warnings: string[] }> {
  const written: string[] = [];
  const warnings: string[] = [];
  if (transcript && doc.transcriptPath) {
    const renamed = renameSpeakers(transcript, map);
    if (transcript.utterances.some((u) => u.speaker !== null && Object.prototype.hasOwnProperty.call(map, u.speaker))) {
      await writeTranscriptSpeakers(deps, doc, transcript, renamed.utterances.map((u) => u.speaker), STALE);
      written.push(doc.transcriptPath);
    }
  }
  try {
    const r = await renameSpeakersInMeetingNotes(deps.vault, notesConfig(deps.settings), meetingPath, map, deps.now());
    for (const w of r.written) if (!written.includes(w)) written.push(w);
  } catch (e) {
    if (!(e instanceof NotesError)) throw e;
    warnings.push(`요약/프로젝트 노트의 화자 이름을 갱신하지 못했습니다: ${e.message}`);
  }
  try {
    const r = await renameMeetingAttendees(deps.vault, meetingPath, map);
    for (const w of r.written) if (!written.includes(w)) written.push(w);
  } catch (e) {
    if (!(e instanceof NotesError)) throw e;
    warnings.push(`참석자 목록의 화자 이름을 갱신하지 못했습니다: ${e.message}`);
  }
  // review signal notes keep speaker names too: they follow, and the reviewer notes are rebuilt from them
  try {
    const r = await renameSpeakersInReview(deps.vault, notesConfig(deps.settings).rootFolder, doc.name, map, deps.now());
    for (const w of r.written) if (!written.includes(w)) written.push(w);
    warnings.push(...r.warnings);
  } catch (e) {
    warnings.push(`리뷰 신호 노트의 화자 이름을 갱신하지 못했습니다: ${e instanceof Error ? e.message : String(e)}`);
  }
  // Titles often show up only once the labels have names: re-decide an absent/automatic meeting kind (rules only).
  const kind = await reRuleMeetingKind(deps, meetingPath, transcript ? renameSpeakers(transcript, map) : null);
  for (const w of kind.written) if (!written.includes(w)) written.push(w);
  if (kind.warning) warnings.push(kind.warning);
  return { written, warnings };
}

export type SpeakerScope = 'one' | 'fromHere' | 'all' | 'range';
export interface SpeakerUndo {
  indices: number[];
  from: string;
  to: string;
  /** The reassign itself set `summary_stale`: undoing it clears the flag again. */
  clearStale?: boolean;
}
export interface ReassignSpeakerInput {
  fromIndex: number;
  label: string;
  startSec: number;
  scope: SpeakerScope;
  name: string;
  /** Scope 'range': the other end of the range (either side of `fromIndex`); defaults to `fromIndex`. */
  toIndex?: number;
}
export interface ReassignSpeakerResult extends AssignSpeakersResult {
  /** Effective scope ('all' when promoted). */
  scope: SpeakerScope;
  /** Utterance indices whose speaker changed. */
  changed: number[];
  /** Only for partial changes that left the other notes untouched. */
  undo: SpeakerUndo | null;
  /** True when summary/project/actions/decisions were not relabelled. */
  notesUntouched: boolean;
  /** The note was flagged `summary_stale: speakers`: its summary no longer matches the speakers. */
  summaryStale: boolean;
}

/**
 * True when every label of `before` became exactly one name in `after` (a pure whole-label rename or merge, which the
 * summary notes follow by themselves). A label that only partly changed, was split, or an unknown speaker that got a
 * name makes it false.
 */
export function isWholeRename(before: (string | null)[], after: (string | null)[]): boolean {
  const to = new Map<string, string>();
  for (let i = 0; i < before.length; i++) {
    const b = before[i];
    const a = after[i] ?? null;
    if (b === null) {
      if (a !== null) return false;
      continue;
    }
    if (a === null) return false;
    const seen = to.get(b);
    if (seen === undefined) to.set(b, a);
    else if (seen !== a) return false;
  }
  return true;
}

/** Flags the meeting note as having a summary that is out of date with its speakers. Never throws; returns a warning. */
export async function markSummaryStale(deps: Pick<AppDeps, 'vault'>, meetingPath: string): Promise<{ written: string[]; warning: string | null }> {
  try {
    const r = await setSummaryStale(deps.vault, meetingPath, 'speakers');
    return { written: r.written, warning: null };
  } catch (e) {
    return { written: [], warning: `요약이 오래됐다는 표시를 남기지 못했습니다: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/**
 * Review signal notes follow a per-utterance speaker change of the transcript `t` (to `after`): each signal keeps the
 * speaker of the utterance it was said in, reviewer notes are rebuilt. No model call. Never throws.
 */
export async function syncReviewSpeakers(
  deps: Pick<AppDeps, 'vault' | 'settings' | 'now'>,
  meetingName: string,
  t: Transcript,
  after: (string | null)[],
  rowsOverride?: { startSec: number; before: string | null; after: string | null }[],
): Promise<{ written: string[]; warnings: string[] }> {
  try {
    const rows = rowsOverride ?? t.utterances.map((u, i) => ({ startSec: u.startSec, before: u.speaker, after: after[i] ?? null }));
    const r = await syncSignalSpeakers(deps.vault, notesConfig(deps.settings).rootFolder, meetingName, rows, deps.now());
    return { written: r.written, warnings: r.warnings };
  } catch (e) {
    return { written: [], warnings: [`리뷰 신호 노트의 화자 이름을 갱신하지 못했습니다: ${e instanceof Error ? e.message : String(e)}`] };
  }
}

/** Utterance indices a scope covers, starting from the tapped row (same original speaker only). */
export function scopeIndices(t: Transcript, fromIndex: number, scope: SpeakerScope, toIndex?: number): number[] {
  const label = t.utterances[fromIndex]?.speaker;
  if (!label) return [];
  if (scope === 'one') return [fromIndex];
  if (scope === 'range') {
    const end = toIndex ?? fromIndex;
    const out: number[] = [];
    for (let i = Math.max(0, Math.min(fromIndex, end)); i <= Math.min(t.utterances.length - 1, Math.max(fromIndex, end)); i++) {
      if (t.utterances[i].speaker === label) out.push(i);
    }
    return out;
  }
  const out: number[] = [];
  for (let i = scope === 'all' ? 0 : fromIndex; i < t.utterances.length; i++) {
    if (t.utterances[i].speaker === label) out.push(i);
  }
  return out;
}

/**
 * Reassigns the speaker of one transcript row, from that row on, between two rows, or everywhere. Partial scopes touch only the
 * transcript (the other notes cannot be relabelled safely); a partial change that leaves no utterance with the old
 * label is promoted to a full rename.
 */
export async function reassignSpeaker(
  deps: AppDeps,
  meetingPath: string,
  input: ReassignSpeakerInput,
): Promise<ReassignSpeakerResult> {
  const name = normalizeSpeakerName(input.name);
  const { doc, transcript } = await loadMeeting(deps, meetingPath);
  if (!transcript || !doc.transcriptPath) throw new InvalidInputError('전사 노트를 찾을 수 없습니다.');
  const u = transcript.utterances[input.fromIndex];
  if (!u) throw new InvalidInputError(STALE);
  if (!u.speaker) throw new InvalidInputError('화자 미상 발언은 이름을 바꿀 수 없습니다.');
  if (u.speaker !== input.label || u.startSec !== input.startSec) throw new InvalidInputError(STALE);
  const label = u.speaker;
  if (name === '' || name === label) {
    return { renamed: {}, written: [], peopleCreated: [], peopleTrashed: [], warnings: [], scope: input.scope, changed: [], undo: null, notesUntouched: true, summaryStale: false };
  }

  if (input.scope === 'range' && input.toIndex !== undefined && !transcript.utterances[input.toIndex]) throw new InvalidInputError(STALE);
  const idx = scopeIndices(transcript, input.fromIndex, input.scope, input.toIndex);
  const all = scopeIndices(transcript, input.fromIndex, 'all');
  if (input.scope === 'all' || idx.length === all.length) {
    const r = await assignSpeakers(deps, meetingPath, { [label]: name });
    return { ...r, scope: 'all', changed: all, undo: null, notesUntouched: false, summaryStale: false };
  }

  const to = transcript.utterances.map((x) => x.speaker);
  for (const i of idx) to[i] = name;
  await writeTranscriptSpeakers(deps, doc, transcript, to, STALE);
  const root = normalizeRoot(notesConfig(deps.settings).rootFolder);
  const stubs = await ensurePeopleStubs(deps.vault, root, [name], deps.now());
  // the summary was written for the old speakers: remember that it is out of date (the user decides about a redo)
  const stale = await markSummaryStale(deps, meetingPath);
  // review signals said in the changed rows follow now (a re-summary does not extract them again)
  const rv = await syncReviewSpeakers(deps, doc.name, transcript, to);
  return {
    renamed: { [label]: name },
    written: [doc.transcriptPath, ...stale.written, ...rv.written],
    peopleCreated: stubs.created,
    peopleTrashed: [],
    warnings: [...(stale.warning ? [stale.warning] : []), ...rv.warnings],
    scope: input.scope,
    changed: idx,
    undo: { indices: idx, from: label, to: name, ...(stale.written.length > 0 ? { clearStale: true } : {}) },
    notesUntouched: true,
    summaryStale: stale.written.length > 0,
  };
}

/** Reverts a partial `reassignSpeaker` (People stubs are kept). */
export async function undoSpeakerReassign(
  deps: AppDeps,
  meetingPath: string,
  undo: SpeakerUndo,
): Promise<{ written: string[] }> {
  const { doc, transcript } = await loadMeeting(deps, meetingPath);
  if (!transcript || !doc.transcriptPath) throw new InvalidInputError('전사 노트를 찾을 수 없습니다.');
  if (undo.indices.some((i) => transcript.utterances[i]?.speaker !== undo.to)) {
    throw new InvalidInputError('그 사이 전사가 바뀌어 되돌릴 수 없습니다.');
  }
  const to = transcript.utterances.map((x) => x.speaker);
  for (const i of undo.indices) to[i] = undo.from;
  await writeTranscriptSpeakers(deps, doc, transcript, to, '그 사이 전사가 바뀌어 되돌릴 수 없습니다.');
  const written = [doc.transcriptPath];
  // the review signals the change moved go back with it (best effort, like the flag below)
  for (const w of (await syncReviewSpeakers(deps, doc.name, transcript, to)).written) if (!written.includes(w)) written.push(w);
  // the flag this change set goes away with it (a flag that was already there stays)
  if (undo.clearStale) {
    try {
      written.push(...(await setSummaryStale(deps.vault, meetingPath, null)).written);
    } catch {
      /* the transcript is reverted; a leftover flag only shows the banner */
    }
  }
  return { written };
}
