/**
 * Transcript -> notes. Same steps as `processMeeting` (src/context/pipeline.ts) but split so that the summary is
 * handed to `onSummary` BEFORE any note is written: a failed write then never repeats the (expensive) LLM call.
 */
import {
  applyContextUpdate,
  buildMeetingContextUpdate,
  ensureProjectNote,
  listProjects,
  readProjectContext,
  selectContext,
  writeContextPack,
  writeIndex,
} from '../context';
import type { ContextProposal } from '../llm';
import { classifyProject, proposeContextUpdate, summarizeMeeting } from '../llm';
import type { MeetingMeta, Transcript } from '../types';
import {
  LlmCallError,
  LlmOutputError,
  NotesError,
  UNSORTED_PROJECT,
  listPeople,
  normalizeForCompare,
  normalizeRoot,
  sanitizeFileName,
  scaffoldVault,
  writeMeetingNotes,
  type ContextWriteResult,
  type MeetingSummary,
  type NotesConfig,
  type ProjectChoice,
  type WriteMeetingResult,
} from '../vault';
import type { CancelFlag } from '../pipeline/transcribeRecording';
import { errorMessage, notesConfig, type AppDeps } from './deps';

/** Thrown by `summarizeAndWrite` / `processPastedTranscript` when cancelled before the notes were written. */
export class FinalizeCancelledError extends Error {
  constructor() {
    super('취소했습니다.');
    this.name = 'FinalizeCancelledError';
  }
}

/** What is stored in the job between summarizing and writing. */
export interface StoredSummary {
  /** The project the user asked for ('' = automatic); the stored result is reused only for the same request. */
  requestedProject: string;
  choice: ProjectChoice;
  summary: MeetingSummary;
  model: string;
  warnings: string[];
}

export type FinalizeStage = 'summarize' | 'write' | 'context';

export interface FinalizeInput {
  meta: MeetingMeta;
  transcript: Transcript;
  /** Previously stored summary (resume); reused instead of calling the LLM when it matches the request. */
  stored?: unknown;
  /** Called with the fresh summary before notes are written. */
  onSummary?: (s: StoredSummary) => Promise<void>;
  onStage?: (stage: FinalizeStage) => void;
  /** Checked before each stage; in-flight LLM results of a cancelled run are discarded (the summary stays stored). */
  signal?: CancelFlag;
}

export interface FinalizeResult {
  project: ProjectChoice;
  meeting: WriteMeetingResult;
  context: ContextWriteResult | null;
  written: string[];
  warnings: string[];
  summaryError: NotesError | null;
  summaryReused: boolean;
}

export function isStoredSummary(v: unknown, requestedProject: string): v is StoredSummary {
  if (!v || typeof v !== 'object') return false;
  const s = v as Partial<StoredSummary>;
  return (
    s.requestedProject === requestedProject &&
    typeof s.model === 'string' &&
    !!s.choice &&
    typeof s.choice.project === 'string' &&
    !!s.summary &&
    Array.isArray(s.summary.summary) &&
    Array.isArray(s.summary.actionItems)
  );
}

function firstNonEmptyLine(text: string): string {
  return text.split(/\r?\n/).map((l) => l.trim()).find((l) => l !== '') ?? '';
}

function pushUnique(list: string[], items: string[]): void {
  for (const i of items) if (!list.includes(i)) list.push(i);
}

/** Creates the vault folder structure once (create-only, so safe to repeat). Never throws. */
export async function ensureScaffold(
  deps: AppDeps,
  force = false,
): Promise<{ written: string[]; skipped: string[]; error?: string }> {
  if (deps.settings.scaffolded && !force) return { written: [], skipped: [] };
  try {
    const r = await scaffoldVault(deps.vault, normalizeRoot(deps.settings.rootFolder), deps.now());
    deps.settings.scaffolded = true;
    await deps.persistSettings?.();
    return r;
  } catch (e) {
    return { written: [], skipped: [], error: errorMessage(e) };
  }
}

async function chooseProject(
  deps: AppDeps,
  cfg: NotesConfig,
  meta: MeetingMeta,
  transcript: Transcript,
  projects: string[],
): Promise<ProjectChoice> {
  const root = normalizeRoot(cfg.rootFolder);
  const requested = meta.project?.trim() ?? '';
  if (requested !== '') {
    if (requested === UNSORTED_PROJECT) {
      return { project: UNSORTED_PROJECT, isNew: false, method: 'meta', confidence: null, reason: '사용자가 지정함' };
    }
    const key = normalizeForCompare(requested);
    const existing = projects.find((p) => normalizeForCompare(p) === key);
    if (existing) return { project: existing, isNew: false, method: 'meta', confidence: null, reason: '사용자가 지정한 프로젝트' };
    return {
      project: sanitizeFileName(requested, 60, '이름없음'),
      isNew: true,
      method: 'meta',
      confidence: null,
      reason: '사용자가 지정한 새 프로젝트',
    };
  }
  const withState: { name: string; stateFirstLine: string }[] = [];
  for (const name of projects) {
    const ctx = await readProjectContext(deps.vault, root, name);
    withState.push({ name, stateFirstLine: ctx ? firstNonEmptyLine(ctx.state) : '' });
  }
  return classifyProject(deps.llm, { projects: withState, transcript, meta, model: cfg.models.light });
}

export async function summarizeAndWrite(deps: AppDeps, input: FinalizeInput): Promise<FinalizeResult> {
  const { vault, llm } = deps;
  const cfg = notesConfig(deps.settings);
  const root = normalizeRoot(cfg.rootFolder);
  const now = deps.now();
  const warnings: string[] = [];
  const requested = input.meta.project?.trim() ?? '';

  const scaffold = await ensureScaffold(deps);
  if (scaffold.error) warnings.push(`초기 설정(폴더/안내 파일) 생성 실패: ${scaffold.error}`);

  const cancelled = (): boolean => input.signal?.aborted === true;
  const throwIfCancelled = (): void => {
    if (cancelled()) throw new FinalizeCancelledError();
  };
  throwIfCancelled();

  const people = await listPeople(vault, root);

  let choice: ProjectChoice;
  let summary: MeetingSummary | null = null;
  let summaryModel = cfg.models.summarize;
  let summaryError: NotesError | null = null;
  let reused = false;

  if (isStoredSummary(input.stored, requested)) {
    choice = input.stored.choice;
    summary = input.stored.summary;
    summaryModel = input.stored.model;
    warnings.push(...input.stored.warnings);
    reused = true;
  } else {
    throwIfCancelled();
    input.onStage?.('summarize');
    const projects = await listProjects(vault, root);
    choice = await chooseProject(deps, cfg, input.meta, input.transcript, projects);
    throwIfCancelled(); // classify result discarded
    const context = await selectContext(vault, cfg, choice.project);
    try {
      const r = await summarizeMeeting(llm, {
        transcript: input.transcript,
        meta: input.meta,
        context,
        model: cfg.models.summarize,
        outputLanguage: cfg.outputLanguage,
      });
      summary = r.summary;
      summaryModel = r.model;
      warnings.push(...r.warnings);
      // Persist before writing notes: a failed write must not cost another LLM call.
      await input.onSummary?.({ requestedProject: requested, choice, summary, model: r.model, warnings: r.warnings });
    } catch (e) {
      if (e instanceof LlmCallError || e instanceof LlmOutputError) summaryError = e;
      else throw e;
    }
  }

  // A summary that finished after cancel is already stored (above) so a resume does not pay for it again.
  throwIfCancelled();
  input.onStage?.('write');
  const meeting = await writeMeetingNotes(vault, root, {
    meta: input.meta,
    transcript: input.transcript,
    summary,
    summaryModel,
    summaryFailure: summaryError ? summaryError.message : null,
    project: choice.project,
    reprocessPath: null,
    force: false,
    people,
    saveTranscript: cfg.saveTranscript,
    now,
  });
  warnings.push(...meeting.warnings);

  const written: string[] = [];
  pushUnique(written, meeting.written);
  let contextResult: ContextWriteResult | null = null;

  // The note exists now, so a late cancel only skips the optional project-context update.
  if (cancelled() && choice.project !== UNSORTED_PROJECT && meeting.summary !== null) {
    warnings.push('취소 요청으로 프로젝트 맥락 갱신을 건너뛰었습니다 (회의 노트는 저장됨).');
  } else if (choice.project !== UNSORTED_PROJECT && meeting.summary !== null) {
    input.onStage?.('context');
    const ctxWritten: string[] = [];
    try {
      const ensured = await ensureProjectNote(vault, root, choice.project, now);
      pushUnique(ctxWritten, ensured.written);
      const current = await readProjectContext(vault, root, choice.project);
      let proposal: ContextProposal | null = null;
      if (current) {
        try {
          proposal = await proposeContextUpdate(llm, {
            project: current,
            summary: meeting.summary,
            meetingNote: meeting.meetingNote,
            meetingDate: input.meta.date,
            model: cfg.models.summarize,
            outputLanguage: cfg.outputLanguage,
          });
          warnings.push(...proposal.warnings);
        } catch (e) {
          if (e instanceof LlmCallError || e instanceof LlmOutputError) {
            warnings.push(`프로젝트 상태 갱신 제안 실패 (결정/액션/회의 링크만 반영): ${e.message}`);
          } else throw e;
        }
      }
      const update = buildMeetingContextUpdate({
        project: choice.project,
        meetingNote: meeting.meetingNote,
        meetingDate: input.meta.date,
        summary: meeting.summary,
        proposal,
      });
      const applied = await applyContextUpdate(vault, cfg, update, now);
      pushUnique(ctxWritten, applied.written);
      const pack = await writeContextPack(vault, cfg, choice.project, now);
      pushUnique(ctxWritten, pack.written);
      contextResult = { ...applied, written: ctxWritten };
    } catch (e) {
      if (!(e instanceof NotesError)) throw e;
      warnings.push(`프로젝트 맥락 갱신 실패 (회의 노트는 저장됨): ${e.message}`);
    }
    pushUnique(written, ctxWritten);
  }

  try {
    const idx = await writeIndex(vault, cfg, now);
    pushUnique(written, idx.written);
  } catch (e) {
    if (!(e instanceof NotesError)) throw e;
    warnings.push(`인덱스 갱신 실패 (회의 노트는 저장됨): ${e.message}`);
  }

  return { project: choice, meeting, context: contextResult, written, warnings, summaryError, summaryReused: reused };
}
