/**
 * "요약 다시 만들기": re-summarizes a meeting from its CURRENT transcript note (current speaker names and text,
 * including term fixes) through the same in-place reprocess path a recording uses. The previous summary goes to the
 * history block, action ids carry over where items match, the project note/context is re-synced, and title, kind,
 * project, attendees, notes and analyses stay as they are. No cached job summary is involved. One serial op.
 */
import type { MeetingMeta } from '../types';
import { InvalidInputError, UNSORTED_PROJECT } from '../vault';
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
}

export interface ResummarizeResult {
  final: FinalizeResult;
  written: string[];
  warnings: string[];
}

export function resummarizeMeeting(deps: AppDeps, meetingPath: string, opts: ResummarizeOptions = {}): Promise<ResummarizeResult> {
  return serialMeetingOp(async () => {
    const { doc, transcript } = await loadMeeting(deps, meetingPath);
    const fm = doc.frontmatter;
    if (fm.movingFrom) throw new InvalidInputError(RESUMMARIZE_MOVING);
    if (!transcript || !doc.transcriptPath || transcript.utterances.length === 0) throw new InvalidInputError(RESUMMARIZE_NO_TRANSCRIPT);

    const project = fm.project && fm.project !== UNSORTED_PROJECT ? fm.project : undefined;
    const meta: MeetingMeta = {
      title: fm.title,
      date: fm.date,
      ...(fm.start ? { startTime: fm.start } : {}),
      ...(fm.durationMin ? { durationMin: fm.durationMin } : {}),
      // the project stays where it is (an Unsorted meeting stays Unsorted)
      project: project ?? UNSORTED_PROJECT,
      attendees: fm.attendees,
      ...(fm.sourceFile ? { sourceFile: fm.sourceFile } : {}),
      ...(fm.fingerprint ? { fingerprint: fm.fingerprint } : {}),
      autoTitle: false,
    };
    const vocab = await vocabularyHints(deps, { project, attendees: fm.attendees, meetingFixes: fm.termFixes });
    const final = await summarizeAndWrite(deps, {
      meta,
      transcript,
      glossary: vocab.terms,
      reprocessPath: meetingPath,
      force: !!opts.force,
      onStage: opts.onStage,
    });
    return { final, written: final.written, warnings: final.warnings };
  });
}
