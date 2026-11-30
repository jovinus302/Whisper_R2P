import type { ContextWriteResult, MeetingSummary } from '../vault';
import {
  InvalidInputError,
  UNSORTED_PROJECT,
  normalizeForCompare,
  normalizeRoot,
  readMeetingDoc,
  sanitizeFileName,
  localDate,
  setMeetingProject,
} from '../vault';
import { runContextStage, runIndexStage, type NotesDeps } from './pipeline';
import { listProjects, readProjectContext } from './projectStore';

export interface AssignProjectResult {
  meetingPath: string;
  project: string;
  /** True when the project note was created by this call. */
  created: boolean;
  context: ContextWriteResult | null;
  written: string[];
  warnings: string[];
}

/**
 * Files an Unsorted (inbox) meeting into a project afterwards: patches the meeting's `project`, then adds the
 * meeting's decisions, actions and link to the project context from the stored canonical. The FIRST filing asks the
 * model for a project-state proposal (like a normal run); re-running on a meeting the project already links makes no
 * model call and changes no state: it only re-syncs decisions, actions, link and pack deterministically.
 * Moving a meeting between two real projects is not supported.
 */
export async function assignMeetingProject(
  deps: NotesDeps,
  meetingPath: string,
  project: string,
): Promise<AssignProjectResult> {
  const { vault, config } = deps;
  const root = normalizeRoot(config.rootFolder);
  const doc = await readMeetingDoc(vault, meetingPath);

  const wanted = project.trim();
  const key = normalizeForCompare(wanted);
  const existing = (await listProjects(vault, root)).find((p) => normalizeForCompare(p) === key);
  const target = existing ?? sanitizeFileName(wanted, 60, '');
  if (target === '' || normalizeForCompare(target) === normalizeForCompare(UNSORTED_PROJECT)) {
    throw new InvalidInputError('프로젝트 이름이 비어 있거나 미분류(Unsorted)입니다.');
  }

  const cur = doc.frontmatter.project?.trim() ?? '';
  const curIsReal = cur !== '' && normalizeForCompare(cur) !== normalizeForCompare(UNSORTED_PROJECT);
  if (curIsReal && normalizeForCompare(cur) !== normalizeForCompare(target)) {
    throw new InvalidInputError(`이미 다른 프로젝트(${cur})에 속한 회의입니다. 프로젝트 간 이동은 지원하지 않습니다.`);
  }
  const finalProject = curIsReal ? cur : target;

  const written: string[] = [];
  const warnings: string[] = [];
  if (!curIsReal) {
    const r = await setMeetingProject(vault, meetingPath, finalProject);
    written.push(...r.written);
  }

  const c = doc.canonical;
  const summary: MeetingSummary | null =
    c && c.origin.kind !== 'placeholder' && c.format === 'structured' ? c.summary : null;
  const meetingDate = doc.frontmatter.date || (/^\d{4}-\d{2}-\d{2}/.exec(doc.name)?.[0] ?? '') || localDate(deps.now());
  const before = await readProjectContext(deps.vault, root, finalProject);
  const alreadyLinked = before !== null && before.meetings.some((m) => m.name === doc.name);
  const derived = summary ? summary.actionItems : [];
  const ctx = await runContextStage(deps, {
    project: finalProject,
    meetingNote: doc.name,
    meetingDate: meetingDate,
    summary,
    replacesEarlierRun: true,
    // the canonical is the previous derivation: nothing is withdrawn unless a project line diverges from it
    withdrawCandidates: derived,
    previousActionIds: alreadyLinked ? derived.map((a) => a.id) : undefined,
    skipProposal: alreadyLinked,
  });
  warnings.push(...ctx.warnings);
  for (const w of ctx.written) if (!written.includes(w)) written.push(w);
  const idx = await runIndexStage(deps);
  warnings.push(...idx.warnings);
  for (const w of idx.written) if (!written.includes(w)) written.push(w);

  return { meetingPath, project: finalProject, created: ctx.created, context: ctx.context, written, warnings };
}
