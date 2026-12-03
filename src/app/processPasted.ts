import { applyRulesToTranscript } from '../glossary/apply';
import { compileRules } from '../glossary/match';
import { parseClovaTranscriptDetailed } from '../share';
import type { MeetingMeta } from '../types';
import { InvalidInputError, localDate, recordTermFixes } from '../vault';
import type { CancelFlag } from '../pipeline/transcribeRecording';
import type { AppDeps } from './deps';
import { summarizeAndWrite, type FinalizeResult, type FinalizeStage } from './finalize';
import { vocabularyHints } from './hints';
import { hhmm } from './processRecording';

export interface PastedTranscriptInput {
  text: string;
  title: string;
  project?: string;
  attendees: string[];
  startedAt: Date;
  titleAuto?: boolean;
}

export interface ProcessPastedResult {
  notePath: string;
  final: FinalizeResult;
  /** Parser notes (e.g. "no speaker/time headers found, treated as one utterance"). */
  parseWarnings: string[];
  /** Places changed by the glossary's automatic correction (0 = none). */
  termFixCount: number;
}

/** Existing transcript text (Clova Note etc.) -> same summarize/write path as a recording. No audio, no job. */
export async function processPastedTranscript(
  deps: AppDeps,
  input: PastedTranscriptInput,
  onStage?: (stage: FinalizeStage) => void,
  signal?: CancelFlag,
): Promise<ProcessPastedResult> {
  if (input.text.trim() === '') throw new InvalidInputError('전사문이 비어 있습니다.');
  // The parser falls back to one speaker-less utterance when it finds no "화자 / 시간" headers.
  const parsed = parseClovaTranscriptDetailed(input.text);
  if (parsed.transcript.utterances.length === 0) throw new InvalidInputError('전사문에서 내용을 찾지 못했습니다.');
  const attendees = input.attendees.map((a) => a.trim()).filter((a) => a !== '');
  const durationSec = parsed.transcript.durationSec;
  const meta: MeetingMeta = {
    title: input.title.trim() !== '' ? input.title.trim() : '붙여넣은 전사문',
    date: localDate(input.startedAt),
    startTime: hhmm(input.startedAt),
    durationMin: durationSec >= 60 ? Math.round(durationSec / 60) : undefined,
    project: input.project?.trim() || undefined,
    attendees,
    autoTitle: input.titleAuto === true || input.title.trim() === '',
  };
  const vocab = await vocabularyHints(deps, { project: input.project, attendees });
  const fix =
    deps.settings.glossaryAutoFix !== false && vocab.rules.length > 0
      ? applyRulesToTranscript(parsed.transcript, compileRules(vocab.rules))
      : { transcript: parsed.transcript, count: 0, applied: [] };
  const final = await summarizeAndWrite(deps, { meta, transcript: fix.transcript, glossary: vocab.terms, onStage, signal });
  const notePath = final.meeting.meetingPath;
  if (fix.applied.length > 0) {
    try {
      const rec = await recordTermFixes(deps.vault, notePath, fix.applied);
      for (const w of rec.written) if (!final.written.includes(w)) final.written.push(w);
    } catch {
      final.warnings.push('적용한 용어 교정을 회의 노트에 기록하지 못했습니다');
    }
  }
  return { notePath, final, parseWarnings: parsed.warnings, termFixCount: fix.count };
}
