import {
  adviseOnAnswer,
  applyApprovedChanges,
  askAboutMeeting,
  attachExternalAnswer,
  buildClipboardText,
  reviseAdvice,
} from '../share';
import {
  InvalidInputError,
  type Advice,
  type AdviseInput,
  type AnalysisEntry,
  type AnalysisOrigin,
  type ApplyResult,
  type AskResult,
  type AskScope,
  type ClipboardKind,
} from '../vault';
import { errorMessage, notesConfig, type AppDeps } from './deps';
import { loadMeeting } from './meeting';

/** Text for the clipboard (summary, transcript, summary + project context, or a transcript subset). */
export async function copyForGpt(deps: AppDeps, meetingPath: string, kind: ClipboardKind): Promise<string> {
  const { doc, transcript, project } = await loadMeeting(deps, meetingPath);
  return buildClipboardText(kind, { meeting: doc, transcript, project });
}

async function adviseInputFor(deps: AppDeps, meetingPath: string, analysisId: string, model?: string): Promise<AdviseInput> {
  const { doc, transcript, project } = await loadMeeting(deps, meetingPath);
  const analysis = doc.analyses.find((a) => a.id === analysisId);
  if (!analysis) throw new InvalidInputError(`추가 분석 ${analysisId}을(를) 회의 노트에서 찾을 수 없습니다.`);
  return {
    meeting: doc,
    analysis,
    transcript,
    project,
    model: model ?? deps.settings.llm.adviseModel,
    outputLanguage: deps.settings.outputLanguage,
  };
}

/** Runs the advise model on an analysis that is already stored in the meeting note. Nothing is applied. */
export async function adviseAttached(deps: AppDeps, meetingPath: string, analysisId: string, model?: string): Promise<Advice> {
  const input = await adviseInputFor(deps, meetingPath, analysisId, model);
  return adviseOnAnswer(deps.llm, input, deps.now());
}

/** Re-runs the advice with a follow-up instruction (e.g. "this is an opinion, not a decision"). Nothing is applied. */
export async function reviseAdviceFor(deps: AppDeps, previous: Advice, instruction: string): Promise<Advice> {
  const input = await adviseInputFor(deps, previous.meetingPath, previous.analysisId, previous.model);
  return reviseAdvice(deps.llm, previous, instruction, input, deps.now());
}

export interface PasteAnswerInput {
  meetingPath: string;
  text: string;
  origin: AnalysisOrigin;
  question: string | null;
  /** Model that produced the text, when known. */
  model: string | null;
}

export interface PasteAnswerResult {
  entry: AnalysisEntry;
  /** Null when the advise call failed; the answer is stored regardless (see adviceError). */
  advice: Advice | null;
  adviceError: string | null;
  written: string[];
}

/** Stores an external answer as an analysis entry, then asks the advise model what it means for the project. */
export async function pasteAnswer(deps: AppDeps, input: PasteAnswerInput): Promise<PasteAnswerResult> {
  const att = await attachExternalAnswer(deps.vault, {
    meetingPath: input.meetingPath,
    text: input.text,
    origin: input.origin,
    question: input.question,
    model: input.model,
    now: deps.now(),
  });
  try {
    const advice = await adviseAttached(deps, input.meetingPath, att.entry.id);
    return { entry: att.entry, advice, adviceError: null, written: att.written };
  } catch (e) {
    return { entry: att.entry, advice: null, adviceError: errorMessage(e), written: att.written };
  }
}

/** Applies exactly the approved change ids. With none approved, nothing is read or written. */
export async function applyAdvice(deps: AppDeps, advice: Advice, approvedIds: string[]): Promise<ApplyResult> {
  if (approvedIds.length === 0) return { applied: [], skipped: [], written: [], context: null, warnings: [] };
  return applyApprovedChanges(deps.vault, notesConfig(deps.settings), advice, approvedIds, deps.now());
}

export interface AskMeetingInput {
  meetingPath: string;
  question: string;
  scope: AskScope;
  /** Any model id the endpoint serves; defaults to the configured advise model. */
  model?: string;
}

export async function askMeeting(deps: AppDeps, input: AskMeetingInput): Promise<AskResult> {
  const { doc, transcript, project } = await loadMeeting(deps, input.meetingPath);
  return askAboutMeeting(
    deps.llm,
    {
      question: input.question,
      scope: input.scope,
      meeting: doc,
      transcript,
      projectContext: project,
      model: input.model?.trim() || deps.settings.llm.adviseModel,
      outputLanguage: deps.settings.outputLanguage,
    },
    deps.now(),
  );
}

/** Stores an answer from askMeeting as an analysis entry and advises on it (same path as a pasted GPT answer). */
export function attachAsked(deps: AppDeps, meetingPath: string, answer: AskResult): Promise<PasteAnswerResult> {
  return pasteAnswer(deps, {
    meetingPath,
    text: answer.answer,
    origin: { kind: 'asked', model: answer.model, scope: answer.scope },
    question: answer.question,
    model: answer.model,
  });
}
