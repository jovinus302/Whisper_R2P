import { renameSpeakersInMeetingNotes } from '../context';
import { renameSpeakers } from '../transcript';
import type { Transcript } from '../types';
import {
  InvalidInputError,
  NotesError,
  ensurePeopleStubs,
  noteNameFromPath,
  normalizeRoot,
  renameMeetingAttendees,
  renderTranscriptNote,
} from '../vault';
import { notesConfig, type AppDeps } from './deps';
import { loadMeeting } from './meeting';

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

/** Speaker name as stored: single spaces, no ` — ` (managed blocks use ` - `), no characters that break wikilinks/headers. */
export function normalizeSpeakerName(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim().split(' — ').join(' - ').replace(/[[\]|*]/g, '').trim();
}

type LoadedDoc = Awaited<ReturnType<typeof loadMeeting>>['doc'];

/** Re-renders a parsed transcript one block per utterance (`keepTurns`), so edits never merge rows or drop line breaks. */
async function writeTranscript(deps: AppDeps, doc: LoadedDoc, t: Transcript): Promise<void> {
  if (!doc.transcriptPath) throw new InvalidInputError('전사 노트를 찾을 수 없습니다.');
  const fm = doc.frontmatter;
  await deps.vault.write(
    doc.transcriptPath,
    renderTranscriptNote({
      name: noteNameFromPath(doc.transcriptPath),
      meetingName: doc.name,
      title: fm.title,
      date: fm.date,
      transcript: t,
      fingerprint: fm.fingerprint,
      keepTurns: true,
    }),
  );
}

export interface AssignSpeakersResult {
  renamed: Record<string, string>;
  written: string[];
  peopleCreated: string[];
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
  if (Object.keys(map).length === 0) return { renamed: {}, written: [], peopleCreated: [], warnings: [] };

  const { doc, transcript } = await loadMeeting(deps, meetingPath);
  if (!transcript || !doc.transcriptPath) throw new InvalidInputError('전사 노트를 찾을 수 없습니다.');
  const known = new Set(transcript.utterances.map((u) => u.speaker));
  for (const label of Object.keys(map)) {
    if (!known.has(label)) throw new InvalidInputError(`전사에 없는 화자입니다: ${label}`);
  }

  const renamed = renameSpeakers(transcript, map);
  await writeTranscript(deps, doc, renamed);
  const root = normalizeRoot(notesConfig(deps.settings).rootFolder);
  const stubs = await ensurePeopleStubs(deps.vault, root, Object.values(map), deps.now());
  const written = [doc.transcriptPath];
  const warnings: string[] = [];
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
  return { renamed: map, written, peopleCreated: stubs.created, warnings };
}

export type SpeakerScope = 'one' | 'fromHere' | 'all';
export interface SpeakerUndo {
  indices: number[];
  from: string;
  to: string;
}
export interface ReassignSpeakerInput {
  fromIndex: number;
  label: string;
  startSec: number;
  scope: SpeakerScope;
  name: string;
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
}

/** Utterance indices a scope covers, starting from the tapped row (same original speaker only). */
export function scopeIndices(t: Transcript, fromIndex: number, scope: SpeakerScope): number[] {
  const label = t.utterances[fromIndex]?.speaker;
  if (!label) return [];
  if (scope === 'one') return [fromIndex];
  const out: number[] = [];
  for (let i = scope === 'all' ? 0 : fromIndex; i < t.utterances.length; i++) {
    if (t.utterances[i].speaker === label) out.push(i);
  }
  return out;
}

/**
 * Reassigns the speaker of one transcript row, from that row on, or everywhere. Partial scopes touch only the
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
  const stale = '전사 노트가 바뀌었습니다. 화면을 새로고침한 뒤 다시 시도해 주세요.';
  if (!u) throw new InvalidInputError(stale);
  if (!u.speaker) throw new InvalidInputError('화자 미상 발언은 이름을 바꿀 수 없습니다.');
  if (u.speaker !== input.label || u.startSec !== input.startSec) throw new InvalidInputError(stale);
  const label = u.speaker;
  if (name === '' || name === label) {
    return { renamed: {}, written: [], peopleCreated: [], warnings: [], scope: input.scope, changed: [], undo: null, notesUntouched: true };
  }

  const idx = scopeIndices(transcript, input.fromIndex, input.scope);
  const all = scopeIndices(transcript, input.fromIndex, 'all');
  if (input.scope === 'all' || idx.length === all.length) {
    const r = await assignSpeakers(deps, meetingPath, { [label]: name });
    return { ...r, scope: 'all', changed: all, undo: null, notesUntouched: false };
  }

  const next: Transcript = {
    ...transcript,
    utterances: transcript.utterances.map((x) => ({ ...x })),
    gaps: transcript.gaps.map((g) => ({ ...g })),
  };
  for (const i of idx) next.utterances[i].speaker = name;
  await writeTranscript(deps, doc, next);
  const root = normalizeRoot(notesConfig(deps.settings).rootFolder);
  const stubs = await ensurePeopleStubs(deps.vault, root, [name], deps.now());
  return {
    renamed: { [label]: name },
    written: [doc.transcriptPath],
    peopleCreated: stubs.created,
    warnings: [],
    scope: input.scope,
    changed: idx,
    undo: { indices: idx, from: label, to: name },
    notesUntouched: true,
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
  const next: Transcript = {
    ...transcript,
    utterances: transcript.utterances.map((x) => ({ ...x })),
    gaps: transcript.gaps.map((g) => ({ ...g })),
  };
  for (const i of undo.indices) next.utterances[i].speaker = undo.from;
  await writeTranscript(deps, doc, next);
  return { written: [doc.transcriptPath] };
}
