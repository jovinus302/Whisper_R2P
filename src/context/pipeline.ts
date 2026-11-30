import type { ContextWriteResult, NotesConfig, ProcessMeetingResult, ProjectChoice, SummarizeResult } from '../vault';
import type { LlmClient, MeetingMeta, Transcript, VaultAdapter } from '../types';
import {
  LlmCallError,
  LlmOutputError,
  NotesError,
  UNSORTED_PROJECT,
  listPeople,
  normalizeForCompare,
  normalizeRoot,
  readMeetingDoc,
  sanitizeFileName,
  writeMeetingNotes,
} from '../vault';
import { classifyProject } from '../llm/classify';
import { proposeContextUpdate } from '../llm/contextUpdate';
import type { ContextProposal } from '../llm/contextUpdate';
import { summarizeMeeting } from '../llm/summarize';
import { writeIndex } from './indexNote';
import { writeContextPack } from './pack';
import { applyContextUpdate, ensureProjectNote, listProjects, readProjectContext } from './projectStore';
import { selectContext } from './select';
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
}

function firstNonEmptyLine(text: string): string {
  return text.split(/\r?\n/).map((l) => l.trim()).find((l) => l !== '') ?? '';
}

async function chooseProject(
  deps: NotesDeps,
  input: ProcessMeetingInput,
  projects: string[],
): Promise<ProjectChoice> {
  const { vault, llm, config } = deps;
  const root = normalizeRoot(config.rootFolder);
  const findExisting = (name: string): string | undefined => {
    const key = normalizeForCompare(name);
    return projects.find((p) => normalizeForCompare(p) === key);
  };
  const fromMeta = (name: string, reason: string): ProjectChoice => {
    if (name === UNSORTED_PROJECT) {
      return { project: UNSORTED_PROJECT, isNew: false, method: 'meta', confidence: null, reason };
    }
    const existing = findExisting(name);
    if (existing) return { project: existing, isNew: false, method: 'meta', confidence: null, reason };
    return {
      project: sanitizeFileName(name, 60, '이름없음'),
      isNew: true,
      method: 'meta',
      confidence: null,
      reason,
    };
  };

  const metaProject = input.meta.project?.trim() ?? '';
  if (input.reprocessPath) {
    const doc = await readMeetingDoc(vault, input.reprocessPath);
    const fm = doc.frontmatter.project;
    if (fm !== null && fm.trim() !== '') return fromMeta(fm.trim(), '재정리: 기존 노트의 프로젝트 유지');
    if (metaProject !== '') return fromMeta(metaProject, '재정리: 메타데이터의 프로젝트');
    return { project: UNSORTED_PROJECT, isNew: false, method: 'meta', confidence: null, reason: '재정리: 프로젝트 없음' };
  }
  if (metaProject !== '') return fromMeta(metaProject, '메타데이터에 지정된 프로젝트');

  const withState: { name: string; stateFirstLine: string }[] = [];
  for (const name of projects) {
    const ctx = await readProjectContext(vault, root, name);
    withState.push({ name, stateFirstLine: ctx ? firstNonEmptyLine(ctx.state) : '' });
  }
  return classifyProject(llm, {
    projects: withState,
    transcript: input.transcript,
    meta: input.meta,
    model: config.models.light,
  });
}

function pushUnique(list: string[], items: string[]): void {
  for (const i of items) if (!list.includes(i)) list.push(i);
}

/**
 * End-to-end pipeline: project choice, context selection, summary, notes, project context, pack, index.
 * The meeting note is the commit point; failures after it become warnings.
 */
export async function processMeeting(deps: NotesDeps, input: ProcessMeetingInput): Promise<ProcessMeetingResult> {
  const { vault, llm, config } = deps;
  const root = normalizeRoot(config.rootFolder);
  const now = deps.now();
  const warnings: string[] = [];
  const reprocess = !!input.reprocessPath;

  // 1-2. people, projects, project choice
  const people = await listPeople(vault, root);
  const projects = await listProjects(vault, root);
  const choice = await chooseProject(deps, input, projects);

  // 3. context for the prompt
  const context = await selectContext(vault, config, choice.project);

  // 4. summary (failure keeps the transcript via a placeholder canonical)
  let summaryResult: SummarizeResult | null = null;
  let summaryError: NotesError | null = null;
  try {
    summaryResult = await summarizeMeeting(llm, {
      transcript: input.transcript,
      meta: input.meta,
      context,
      model: config.models.summarize,
      outputLanguage: config.outputLanguage,
    });
    for (const w of summaryResult.warnings) warnings.push(w);
  } catch (e) {
    if (e instanceof LlmCallError || e instanceof LlmOutputError) summaryError = e;
    else throw e;
  }

  // 5. notes (throws: nothing else was written)
  const meeting = await writeMeetingNotes(vault, root, {
    meta: input.meta,
    transcript: input.transcript,
    summary: summaryResult ? summaryResult.summary : null,
    summaryModel: config.models.summarize,
    summaryFailure: summaryError ? summaryError.message : null,
    project: choice.project,
    reprocessPath: input.reprocessPath ?? null,
    force: !!input.force,
    people,
    saveTranscript: config.saveTranscript,
    now,
  });
  for (const w of meeting.warnings) warnings.push(w);

  const written: string[] = [];
  pushUnique(written, meeting.written);
  let contextResult: ContextWriteResult | null = null;

  // 6. project context (never on reprocess, never for Unsorted, never without a summary)
  if (choice.project !== UNSORTED_PROJECT && !reprocess && meeting.summary !== null) {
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
            model: config.models.summarize,
            outputLanguage: config.outputLanguage,
          });
          for (const w of proposal.warnings) warnings.push(w);
        } catch (e) {
          if (e instanceof LlmCallError || e instanceof LlmOutputError) {
            warnings.push(`프로젝트 상태 갱신 제안 실패 (결정/액션/회의 링크만 반영): ${e.message}`);
            proposal = null;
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
      const applied = await applyContextUpdate(vault, config, update, now);
      pushUnique(ctxWritten, applied.written);
      const pack = await writeContextPack(vault, config, choice.project, now);
      pushUnique(ctxWritten, pack.written);
      contextResult = { ...applied, written: ctxWritten };
    } catch (e) {
      if (!(e instanceof NotesError)) throw e;
      warnings.push(`프로젝트 맥락 갱신 실패 (회의 노트는 저장됨): ${e.message}`);
      const partial = (e as { written?: unknown }).written;
      if (Array.isArray(partial)) pushUnique(ctxWritten, partial.map(String));
    }
    pushUnique(written, ctxWritten);
  }

  // 7. index
  try {
    const idx = await writeIndex(vault, config, now);
    pushUnique(written, idx.written);
  } catch (e) {
    if (!(e instanceof NotesError)) throw e;
    warnings.push(`인덱스 갱신 실패 (회의 노트는 저장됨): ${e.message}`);
  }

  return { project: choice, meeting, context: contextResult, written, warnings, summaryError };
}
