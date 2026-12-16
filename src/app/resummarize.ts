/**
 * "요약 다시 만들기": re-summarizes a meeting from its CURRENT transcript note (current speaker names and text,
 * including term fixes) through the same in-place reprocess path a recording uses. The previous summary goes to the
 * history block, action ids carry over where items match, the project note/context is re-synced, and title, kind,
 * project, attendees, notes and analyses stay as they are. No cached job summary is involved. One serial op.
 */
import type { MeetingMeta, Transcript } from '../types';
import type { CancelFlag } from '../pipeline/transcribeRecording';
import { InvalidInputError, UNSORTED_PROJECT, genericSpeakerLabels, renderCanonicalBody, type MeetingDoc } from '../vault';
import { serialMeetingOp } from './assignProject';
import type { AppDeps } from './deps';
import { summarizeAndWrite, type FinalizeResult, type FinalizeStage } from './finalize';
import { vocabularyHints } from './hints';
import { loadMeeting } from './meeting';

export const RESUMMARIZE_MOVING = '프로젝트 이동이 끝나지 않았습니다. 먼저 ‘마저 옮기기’로 이동을 마쳐 주세요.';
export const RESUMMARIZE_NO_TRANSCRIPT = '전사 노트를 찾을 수 없어 요약을 다시 만들 수 없습니다.';

export interface ResummarizeOptions {
  /** Allow replacing the summary of a note marked 'reviewed' (the caller asked the user first). */
  force?: boolean;
  onStage?: (stage: FinalizeStage) => void;
  /** Cancels before the notes are written (never afterwards). */
  signal?: CancelFlag;
}

export interface ResummarizeResult {
  final: FinalizeResult;
  written: string[];
  warnings: string[];
  /** Speaker of every utterance of the transcript the summary was made from. */
  speakersUsed: (string | null)[];
}

export type RedoBlock = 'no-transcript' | 'moving' | 'not-generic' | 'names-missing' | 'reviewed' | 'edited' | 'setting-off';
export interface RedoCheck {
  /** The summary may be re-made automatically now. */
  auto: boolean;
  block: RedoBlock | null;
  /** Generic labels still in the transcript. */
  missing: string[];
}

function normalizeMd(s: string): string {
  return s
    // a whole rename writes plain names where a fresh render links them ([[name]])
    .replace(/\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g, '$1')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n+$/, '');
}

/** True when the canonical summary was not (only) made by the pipeline: promoted, corrected, or edited by hand. */
export function summaryHandEdited(doc: MeetingDoc): boolean {
  const c = doc.canonical;
  if (!c || c.origin.kind !== 'pipeline') return true;
  if (c.summary === null) return true;
  if (doc.history.some((h) => h.reason === 'correct' && h.replacedAt >= c.origin.at)) return true;
  return normalizeMd(renderCanonicalBody(c.summary)) !== normalizeMd(c.markdown);
}

/** Whether the summary of a meeting whose speakers were just assigned may be re-made automatically (once). */
export function checkSummaryRedo(doc: MeetingDoc, transcript: Transcript | null, settingOn: boolean): RedoCheck {
  const fm = doc.frontmatter;
  const missing = transcript ? genericSpeakerLabels(transcript) : [];
  const block = (b: RedoBlock): RedoCheck => ({ auto: false, block: b, missing });
  if (!transcript || !doc.transcriptPath || transcript.utterances.length === 0) return block('no-transcript');
  if (fm.sourceKind === 'minutes') return block('not-generic');
  if (fm.movingFrom) return block('moving');
  if (fm.summarySpeakers !== 'generic') return block('not-generic');
  if (missing.length > 0) return block('names-missing');
  if (fm.status === 'reviewed') return block('reviewed');
  if (summaryHandEdited(doc)) return block('edited');
  if (!settingOn) return block('setting-off');
  return { auto: true, block: null, missing };
}

export function resummarizeMeeting(deps: AppDeps, meetingPath: string, opts: ResummarizeOptions = {}): Promise<ResummarizeResult> {
  return serialMeetingOp(async () => {
    const { doc, transcript } = await loadMeeting(deps, meetingPath);
    const fm = doc.frontmatter;
    if (fm.movingFrom) throw new InvalidInputError(RESUMMARIZE_MOVING);
    if (!transcript || !doc.transcriptPath || transcript.utterances.length === 0) throw new InvalidInputError(RESUMMARIZE_NO_TRANSCRIPT);

    const confirmed = fm.attendeesInferred ? [] : fm.attendees;
    const project = fm.project && fm.project !== UNSORTED_PROJECT ? fm.project : undefined;
    const meta: MeetingMeta = {
      title: fm.title,
      date: fm.date,
      ...(fm.start ? { startTime: fm.start } : {}),
      ...(fm.durationMin ? { durationMin: fm.durationMin } : {}),
      // the project stays where it is (an Unsorted meeting stays Unsorted)
      project: project ?? UNSORTED_PROJECT,
      // a guessed attendee list is re-derived, not promoted to a user-entered one
      attendees: confirmed,
      ...(fm.sourceFile ? { sourceFile: fm.sourceFile } : {}),
      ...(fm.fingerprint ? { fingerprint: fm.fingerprint } : {}),
      autoTitle: false,
      ...(fm.sourceKind === 'minutes' ? { sourceKind: 'minutes' as const, minutesMode: 'restructure' as const, ...(fm.roleMap ? { roleMap: fm.roleMap } : {}) } : {}),
    };
    const vocab = await vocabularyHints(deps, { project, attendees: confirmed, meetingFixes: fm.termFixes });
    const final = await summarizeAndWrite(deps, {
      meta,
      transcript,
      glossary: vocab.terms,
      reprocessPath: meetingPath,
      force: !!opts.force,
      currentTranscript: true,
      onStage: opts.onStage,
      signal: opts.signal,
    });
    return { final, written: final.written, warnings: final.warnings, speakersUsed: transcript.utterances.map((u) => u.speaker) };
  });
}
