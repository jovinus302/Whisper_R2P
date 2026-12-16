import { MAX_MINUTES_CHARS } from '../llm/restructureMinutes';
import { MIN_SUMMARIZABLE_CHARS, transcriptChars } from '../llm/summarize';
import type { MeetingMeta } from '../types';
import { InvalidInputError, minutesTranscript, normalizeMinutesText } from '../vault';
import type { CancelFlag } from '../pipeline/transcribeRecording';
import type { AppDeps } from './deps';
import { summarizeAndWrite, type FinalizeStage } from './finalize';
import type { ProcessPastedResult } from './processPasted';

export interface ImportMinutesInput {
  text: string;
  title: string;
  titleAuto?: boolean;
  project?: string;
  attendees: string[];
  date: string;
  startTime?: string;
  mode: 'restructure' | 'verbatim';
  /** Role -> person name given by the user (e.g. { PM: '한새봄' }). */
  roleMap?: Record<string, string>;
}

/** FNV-1a 32-bit hash of the normalized text. */
function minutesFingerprint(text: string): string {
  let h = 0x811c9dc5;
  const s = normalizeMinutesText(text);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `minutes-${h.toString(16).padStart(8, '0')}`;
}

function firstLineTitle(text: string): string {
  const line = normalizeMinutesText(text)
    .split('\n')
    .map((l) => l.replace(/^[\s>*#-]+/, '').replace(/\*\*/g, '').trim())
    .find((l) => l !== '');
  return line ? (line.length > 40 ? line.slice(0, 40).trim() : line) : '가져온 회의록';
}

/**
 * Already-written minutes -> a meeting. The original is kept as one speaker-less transcript block; "restructure" asks
 * the summarize model to re-file it into the summary fields, "verbatim" stores the text as the summary without a model call.
 */
export async function processImportedMinutes(
  deps: AppDeps,
  input: ImportMinutesInput,
  onStage?: (stage: FinalizeStage) => void,
  signal?: CancelFlag,
): Promise<ProcessPastedResult> {
  if (input.text.trim() === '') throw new InvalidInputError('회의록이 비어 있습니다.');
  const transcript = minutesTranscript(input.text);
  const warnings: string[] = [];
  let mode = input.mode;
  if (mode === 'restructure') {
    if (input.text.length > MAX_MINUTES_CHARS) {
      throw new InvalidInputError(
        `회의록이 너무 깁니다 (${input.text.length}자). ${MAX_MINUTES_CHARS}자 이하로 나누어 가져오거나 ‘원문 그대로 저장’을 선택해 주세요.`,
      );
    }
    if (transcriptChars(transcript) < MIN_SUMMARIZABLE_CHARS) {
      mode = 'verbatim';
      warnings.push('내용이 짧아 정리하지 않고 원문 그대로 저장했습니다.');
    }
  }
  const typed = input.title.trim();
  const title = typed !== '' ? typed : mode === 'verbatim' ? firstLineTitle(input.text) : '가져온 회의록';
  const autoTitle = typed === '' && mode === 'restructure';
  const attendees = input.attendees.map((a) => a.trim()).filter((a) => a !== '');
  const meta: MeetingMeta = {
    title,
    date: input.date,
    ...(input.startTime ? { startTime: input.startTime } : {}),
    project: input.project?.trim() || undefined,
    attendees,
    autoTitle,
    sourceKind: 'minutes',
    ...(input.roleMap && Object.keys(input.roleMap).length > 0 ? { roleMap: input.roleMap } : {}),
    minutesMode: mode,
    fingerprint: minutesFingerprint(input.text),
  };
  const final = await summarizeAndWrite(deps, { meta, transcript, glossary: [], minutesText: input.text, onStage, signal });
  return { notePath: final.meeting.meetingPath, final, parseWarnings: warnings, termFixCount: 0 };
}
