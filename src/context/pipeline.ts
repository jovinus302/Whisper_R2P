import type {
  ActionItem,
  ContextWriteResult,
  IsoDate,
  MeetingDoc,
  MeetingSummary,
  NotesConfig,
  ProcessMeetingResult,
  ProjectChoice,
  ProjectContext,
} from '../vault';
import type { LlmClient, MeetingMeta, Transcript, VaultAdapter } from '../types';
import {
  LlmCallError,
  LlmOutputError,
  NotesError,
  UNSORTED_PROJECT,
  emptySummary,
  SPEAKER_LABEL_RE,
  assertReprocessable,
  listPeople,
  normalizeForCompare,
  normalizeRoot,
  readTranscriptForMeeting,
  sanitizeFileName,
  unwikilink,
  writeMeetingNotes,
} from '../vault';
import { renameSpeakers } from '../transcript';
import { classifyProject } from '../llm/classify';
import { proposeContextUpdate } from '../llm/contextUpdate';
import type { ContextProposal } from '../llm/contextUpdate';
import { summarizeMeeting } from '../llm/summarize';
import { writeIndex } from './indexNote';
import { isLaterMeeting, latestMeetingName } from './meetingOrder';
import { writeContextPack } from './pack';
import { applyContextUpdate, ensureProjectNote, listProjects, readProjectContext } from './projectStore';
import { selectContext } from './select';
import { inferSpeakerMapping } from './speakerMap';
import { buildMeetingContextUpdate } from './update';

export interface NotesDeps {
  vault: VaultAdapter;
  llm: LlmClient;
  config: NotesConfig;
  now: () => Date;
}

export interface ProcessMeetingInput {
  meta: MeetingMeta;
  transcript: Transcript;
  reprocessPath?: string | null;
  force?: boolean;
  /** Terms the summary may use to normalise heard words (settings glossary + project glossary). */
  glossary?: string[];
}

/** Thrown when a run is cancelled before the meeting note was written. */
export class FinalizeCancelledError extends Error {
  constructor() {
    super('취소했습니다.');
    this.name = 'FinalizeCancelledError';
  }
}

export type MeetingStage = 'summarize' | 'write' | 'context';

/** Structurally equal to CancelFlag (src/pipeline); declared here to keep the layers apart. */
interface AbortFlag {
  readonly aborted: boolean;
}

/** A summary produced earlier (stored in the job) that may be reused instead of calling the model again. */
export interface ReusedSummary {
  choice: ProjectChoice;
  summary: MeetingSummary;
  model: string;
  warnings: string[];
}

export interface RunMeetingInput extends ProcessMeetingInput {
  reuse?: ReusedSummary | null;
  /** Called with the fresh summary BEFORE any note is written. */
  onSummary?: (s: ReusedSummary) => Promise<void>;
  onStage?: (s: MeetingStage) => void;
  signal?: AbortFlag;
}

export interface RunMeetingResult extends ProcessMeetingResult {
  summaryReused: boolean;
}

function firstNonEmptyLine(text: string): string {
  return text.split(/\r?\n/).map((l) => l.trim()).find((l) => l !== '') ?? '';
}

function pushUnique(list: string[], items: string[]): void {
  for (const i of items) if (!list.includes(i)) list.push(i);
}

/** Job caches written by older versions may hold an automatic 'new project' choice; it becomes Unsorted. */
function legacyChoice(c: ProjectChoice): ProjectChoice {
  if (!c.isNew || c.method === 'meta') return c;
  return {
    project: UNSORTED_PROJECT,
    isNew: false,
    method: 'fallback',
    confidence: c.confidence,
    reason: '이전 버전의 자동 새 프로젝트 판단을 미분류로 전환',
    suggestedProject: c.project,
  };
}

function choiceFromMeta(projects: string[], name: string, reason: string): ProjectChoice {
  if (name === UNSORTED_PROJECT) {
    return { project: UNSORTED_PROJECT, isNew: false, method: 'meta', confidence: null, reason };
  }
  const key = normalizeForCompare(name);
  const found = projects.find((p) => normalizeForCompare(p) === key);
  if (found) return { project: found, isNew: false, method: 'meta', confidence: null, reason };
  return { project: sanitizeFileName(name, 60, '이름없음'), isNew: true, method: 'meta', confidence: null, reason };
}

/**
 * Reprocessing never moves a meeting between projects: an existing note that already belongs to a real project keeps
 * it, whatever was requested or stored earlier. Null when the note is new or still Unsorted.
 */
export function keepExistingProject(
  projects: string[],
  existing: MeetingDoc | null,
  requested: string,
): { choice: ProjectChoice; warnings: string[] } | null {
  const kept = existing?.frontmatter.project?.trim() ?? '';
  if (!existing || kept === '' || normalizeForCompare(kept) === normalizeForCompare(UNSORTED_PROJECT)) return null;
  const warnings: string[] = [];
  if (requested !== '' && normalizeForCompare(requested) !== normalizeForCompare(kept)) {
    warnings.push(`기존 프로젝트 ${kept}를 유지했습니다 (요청한 프로젝트: ${requested})`);
  }
  return { choice: choiceFromMeta(projects, kept, '재처리: 기존 노트의 프로젝트 유지'), warnings };
}

export async function chooseProject(
  deps: NotesDeps,
  args: { meta: MeetingMeta; transcript: Transcript; projects: string[]; existing: MeetingDoc | null },
): Promise<{ choice: ProjectChoice; warnings: string[] }> {
  const { vault, llm, config } = deps;
  const { meta, transcript, projects, existing } = args;
  const root = normalizeRoot(config.rootFolder);

  const requested = meta.project?.trim() ?? '';
  const kept = keepExistingProject(projects, existing, requested);
  if (kept) return kept;
  const warnings: string[] = [];
  if (requested !== '') return { choice: choiceFromMeta(projects, requested, '사용자가 지정한 프로젝트'), warnings };

  const withState: { name: string; stateFirstLine: string }[] = [];
  for (const name of projects) {
    const ctx = await readProjectContext(vault, root, name);
    withState.push({ name, stateFirstLine: ctx ? firstNonEmptyLine(ctx.state) : '' });
  }
  const choice = await classifyProject(llm, {
    projects: withState,
    transcript,
    meta,
    model: config.models.light,
  });
  return { choice, warnings };
}

/** ensure project note -> propose -> build -> apply -> pack. Failures after the meeting note become warnings. */
export async function runContextStage(
  deps: NotesDeps,
  args: {
    project: string;
    meetingNote: string;
    meetingDate: IsoDate;
    summary: MeetingSummary | null;
    replacesEarlierRun: boolean;
    /** Actions the earlier run of this meeting derived (the only ones a re-derived run may withdraw). */
    withdrawCandidates?: ActionItem[];
    /** Ids that belonged to an earlier run (see ContextUpdate.previousActionIds). */
    previousActionIds?: string[];
    /** Do not ask the model for a state/action proposal (deterministic re-sync of an already linked meeting). */
    skipProposal?: boolean;
  },
): Promise<{ context: ContextWriteResult | null; written: string[]; warnings: string[]; created: boolean }> {
  const { vault, llm, config } = deps;
  const root = normalizeRoot(config.rootFolder);
  const now = deps.now();
  const warnings: string[] = [];
  const ctxWritten: string[] = [];
  let context: ContextWriteResult | null = null;
  let created = false;
  try {
    const ensured = await ensureProjectNote(vault, root, args.project, now);
    created = ensured.created;
    pushUnique(ctxWritten, ensured.written);
    let proposal: ContextProposal | null = null;
    if (args.summary !== null && !args.skipProposal) {
      const current = await readProjectContext(vault, root, args.project);
      if (current) {
        // A re-run must not update or resolve this meeting's own actions, nor overwrite a newer project state.
        // The same goes for actions of LATER meetings: this run must not rewrite what a newer meeting derived.
        const hiddenIds = new Set<string>();
        const laterIds = new Set<string>();
        if (args.replacesEarlierRun) {
          for (const a of current.actions) {
            if (a.sourceNote === null) continue; // legacy / hand-typed: no source to compare, stays editable
            if (a.sourceNote === args.meetingNote) hiddenIds.add(a.id);
            else if (isLaterMeeting(unwikilink(a.sourceNote), args.meetingNote)) {
              hiddenIds.add(a.id);
              laterIds.add(a.id);
            }
          }
        }
        const forModel: ProjectContext = args.replacesEarlierRun
          ? { ...current, actions: current.actions.filter((a) => !hiddenIds.has(a.id)) }
          : current;
        try {
          proposal = await proposeContextUpdate(llm, {
            project: forModel,
            summary: args.summary,
            meetingNote: args.meetingNote,
            meetingDate: args.meetingDate,
            model: config.models.summarize,
            outputLanguage: config.outputLanguage,
          });
          warnings.push(...proposal.warnings);
          if (hiddenIds.size > 0) {
            // defensive: the model may still target an action it was not shown
            const droppedLater = new Set<string>();
            const keep = <T extends { id: string }>(list: T[]): T[] =>
              list.filter((x) => {
                if (!hiddenIds.has(x.id)) return true;
                if (laterIds.has(x.id)) droppedLater.add(x.id);
                return false;
              });
            proposal = { ...proposal, updateActions: keep(proposal.updateActions), resolveActions: keep(proposal.resolveActions) };
            if (droppedLater.size > 0) {
              warnings.push(`이후 회의의 액션 ${droppedLater.size}건에 대한 변경 제안은 적용하지 않았습니다`);
            }
          }
          const latest = latestMeetingName([current.lastMeeting, ...current.meetings.map((m) => m.name)]);
          if (args.replacesEarlierRun && proposal.newState !== null && latest !== null && isLaterMeeting(latest, args.meetingNote)) {
            proposal = { ...proposal, newState: null };
            warnings.push('이후 회의가 이미 반영된 프로젝트라 이 회의에서 제안한 프로젝트 상태 변경은 적용하지 않았습니다.');
          }
        } catch (e) {
          if (e instanceof LlmCallError || e instanceof LlmOutputError) {
            warnings.push(`프로젝트 상태 갱신 제안 실패 (결정/액션/회의 링크만 반영): ${e.message}`);
          } else throw e;
        }
      }
    }
    const update = buildMeetingContextUpdate({
      project: args.project,
      meetingNote: args.meetingNote,
      meetingDate: args.meetingDate,
      summary: args.summary ?? emptySummary(),
      proposal,
      // a link-only update has no derived actions to compare with: never withdraw anything then
      replacesEarlierRun: args.replacesEarlierRun && args.summary !== null,
      withdrawCandidates: args.withdrawCandidates,
      previousActionIds: args.previousActionIds,
    });
    const applied = await applyContextUpdate(vault, config, update, now);
    const held = applied.report.actionsHeldBack;
    if (held.length > 0) {
      warnings.push(
        `이후 회의가 이미 반영된 프로젝트라 새로 도출된 액션 ${held.length}건은 프로젝트에 추가하지 않았습니다 (회의 노트에는 남아 있습니다)`,
      );
    }
    pushUnique(ctxWritten, applied.written);
    const pack = await writeContextPack(vault, config, args.project, now);
    pushUnique(ctxWritten, pack.written);
    context = { ...applied, written: ctxWritten };
  } catch (e) {
    if (!(e instanceof NotesError)) throw e;
    warnings.push(`프로젝트 맥락 갱신 실패 (회의 노트는 저장됨): ${e.message}`);
    const partial = (e as { written?: unknown }).written;
    if (Array.isArray(partial)) pushUnique(ctxWritten, partial.map(String));
  }
  return { context, written: ctxWritten, warnings, created };
}

export async function runIndexStage(deps: NotesDeps): Promise<{ written: string[]; warnings: string[] }> {
  try {
    const idx = await writeIndex(deps.vault, deps.config, deps.now());
    return { written: idx.written, warnings: [] };
  } catch (e) {
    if (!(e instanceof NotesError)) throw e;
    return { written: [], warnings: [`인덱스 갱신 실패 (회의 노트는 저장됨): ${e.message}`] };
  }
}

/**
 * The one definition of the stage order: people, project choice, context selection, summary, notes (commit point),
 * project context, pack, index. The summary is handed to `onSummary` BEFORE any note is written.
 */
export async function runMeetingPipeline(deps: NotesDeps, input: RunMeetingInput): Promise<RunMeetingResult> {
  const { vault, llm, config } = deps;
  const root = normalizeRoot(config.rootFolder);
  const now = deps.now();
  const warnings: string[] = [];
  const reprocess = !!input.reprocessPath;

  const cancelled = (): boolean => input.signal?.aborted === true;
  const throwIfCancelled = (): void => {
    if (cancelled()) throw new FinalizeCancelledError();
  };
  throwIfCancelled();

  const people = await listPeople(vault, root);
  // Fail before any model call when the note cannot be reprocessed.
  const existing = input.reprocessPath ? await assertReprocessable(vault, input.reprocessPath, !!input.force) : null;

  // Carry speaker names over from the note's transcript: a fresh transcription may number the labels differently.
  let transcript = input.transcript;
  if (existing) {
    const prev = await readTranscriptForMeeting(vault, root, existing);
    if (prev) {
      const m = inferSpeakerMapping(prev, transcript);
      if (Object.keys(m.map).length > 0) transcript = renameSpeakers(transcript, m.map);
      if (m.unmatchedNames.length > 0) {
        warnings.push(`화자 이름을 자동으로 이어받지 못했습니다: ${m.unmatchedNames.join(', ')} (화자 지정을 다시 해 주세요)`);
      }
    } else if (transcript.utterances.some((u) => u.speaker !== null && SPEAKER_LABEL_RE.test(u.speaker.trim()))) {
      warnings.push('이전 전사 노트를 찾지 못해 화자 이름을 이어받지 못했습니다 (화자 지정을 다시 해 주세요)');
    }
  }

  let choice: ProjectChoice;
  let summary: MeetingSummary | null = null;
  let summaryModel = config.models.summarize;
  let summaryError: NotesError | null = null;
  let reused = false;

  if (input.reuse) {
    choice = legacyChoice(input.reuse.choice);
    const kept = keepExistingProject(await listProjects(vault, root), existing, input.meta.project?.trim() ?? '');
    if (kept) {
      // the stored choice may predate a later filing of the note: the note's own project wins
      if (normalizeForCompare(kept.choice.project) !== normalizeForCompare(choice.project)) choice = kept.choice;
      warnings.push(...kept.warnings);
    }
    summary = input.reuse.summary;
    summaryModel = input.reuse.model;
    warnings.push(...input.reuse.warnings);
    reused = true;
  } else {
    throwIfCancelled();
    input.onStage?.('summarize');
    const projects = await listProjects(vault, root);
    const chosen = await chooseProject(deps, { meta: input.meta, transcript, projects, existing });
    choice = chosen.choice;
    warnings.push(...chosen.warnings);
    throwIfCancelled(); // classify result discarded
    const context = await selectContext(
      vault,
      config,
      choice.project,
      existing ? { excludeMeeting: existing.name } : {},
    );
    try {
      const r = await summarizeMeeting(llm, {
        transcript,
        meta: input.meta,
        context,
        model: config.models.summarize,
        outputLanguage: config.outputLanguage,
        ...(input.glossary && input.glossary.length > 0 ? { glossary: input.glossary } : {}),
      });
      summary = r.summary;
      summaryModel = r.model;
      warnings.push(...r.warnings);
      // Persist before writing notes: a failed write must not cost another LLM call.
      await input.onSummary?.({ choice, summary, model: r.model, warnings: r.warnings });
    } catch (e) {
      if (e instanceof LlmCallError || e instanceof LlmOutputError) summaryError = e;
      else throw e;
    }
  }

  // Reprocessing must not replace a good summary with a placeholder: stop before anything is written.
  if (existing && summary === null && summaryError) throw summaryError;

  // Unsorted: offer the summary's project suggestion (informational; never filed automatically).
  if (choice.project === UNSORTED_PROJECT && !choice.suggestedProject && summary?.newProject) {
    const suggestion = sanitizeFileName(summary.newProject, 60, '');
    if (suggestion !== '' && suggestion !== UNSORTED_PROJECT) choice = { ...choice, suggestedProject: suggestion };
  }

  // A summary that finished after cancel is already stored (above) so a resume does not pay for it again.
  throwIfCancelled();
  input.onStage?.('write');
  let priorActions: ActionItem[] = [];
  const earlier = existing?.canonical;
  const earlierDerived: ActionItem[] =
    earlier && earlier.origin.kind !== 'placeholder' && earlier.summary ? earlier.summary.actionItems : [];
  if (existing && choice.project !== UNSORTED_PROJECT) {
    const pc = await readProjectContext(vault, root, choice.project);
    priorActions = pc ? pc.actions.filter((a) => a.sourceNote === existing.name) : [];
  }
  const meeting = await writeMeetingNotes(vault, root, {
    meta: input.meta,
    transcript,
    summary,
    summaryModel,
    summaryFailure: summaryError ? summaryError.message : null,
    project: choice.project,
    suggestedProject: choice.project === UNSORTED_PROJECT ? choice.suggestedProject : undefined,
    reprocessPath: input.reprocessPath ?? null,
    force: !!input.force,
    people,
    saveTranscript: config.saveTranscript,
    priorActions,
    now,
  });
  warnings.push(...meeting.warnings);

  const written: string[] = [];
  pushUnique(written, meeting.written);
  let contextResult: ContextWriteResult | null = null;

  // The note exists now, so a late cancel only skips the optional project-context update.
  const wantsContext = choice.project !== UNSORTED_PROJECT && meeting.summary !== null;
  if (wantsContext && cancelled()) {
    warnings.push('취소 요청으로 프로젝트 맥락 갱신을 건너뛰었습니다 (회의 노트는 저장됨).');
  } else if (wantsContext) {
    input.onStage?.('context');
    const ctx = await runContextStage(deps, {
      project: choice.project,
      meetingNote: meeting.meetingNote,
      meetingDate: meeting.meetingDate,
      summary: meeting.summary,
      replacesEarlierRun: reprocess,
      withdrawCandidates: reprocess ? earlierDerived : undefined,
      previousActionIds: reprocess ? [...earlierDerived, ...priorActions].map((a) => a.id) : undefined,
    });
    warnings.push(...ctx.warnings);
    contextResult = ctx.context;
    pushUnique(written, ctx.written);
  }

  const idx = await runIndexStage(deps);
  pushUnique(written, idx.written);
  warnings.push(...idx.warnings);

  return { project: choice, meeting, context: contextResult, written, warnings, summaryError, summaryReused: reused };
}

/** Same as `runMeetingPipeline` without resume/cancel hooks. */
export async function processMeeting(deps: NotesDeps, input: ProcessMeetingInput): Promise<ProcessMeetingResult> {
  return runMeetingPipeline(deps, input);
}
