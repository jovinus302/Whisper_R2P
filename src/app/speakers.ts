import { renameSpeakersInMeetingNotes } from '../context';
import { renameSpeakers } from '../transcript';
import type { Transcript } from '../types';
import {
  InvalidInputError,
  NotesError,
  SPEAKER_LABEL_RE,
  ensurePeopleStubs,
  noteNameFromPath,
  normalizeRoot,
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

/** Speaker labels of a transcript with sample utterances (null speakers are skipped). Generic labels come first. */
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
  return out.sort((a, b) => Number(SPEAKER_LABEL_RE.test(b.label)) - Number(SPEAKER_LABEL_RE.test(a.label)));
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
    const name = raw.replace(/\s+/g, ' ').trim();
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
  const fm = doc.frontmatter;
  await deps.vault.write(
    doc.transcriptPath,
    renderTranscriptNote({
      name: noteNameFromPath(doc.transcriptPath),
      meetingName: doc.name,
      title: fm.title,
      date: fm.date,
      transcript: renamed,
      fingerprint: fm.fingerprint,
    }),
  );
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
  return { renamed: map, written, peopleCreated: stubs.created, warnings };
}
