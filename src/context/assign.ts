import type { ContextWriteResult, MeetingSummary, MeetingDoc } from '../vault';
import {
  InvalidInputError,
  findBlocks,
  NotesError,
  UNSORTED_PROJECT,
  normalizeForCompare,
  normalizeRoot,
  parseFrontmatter,
  projectNotePath,
  readMeetingDoc,
  sanitizeFileName,
  localDate,
  setMeetingProject,
} from '../vault';
import { writeContextPack } from './pack';
import { runContextStage, runIndexStage, type NotesDeps } from './pipeline';
import { ensureProjectNote, listProjects, readProjectContext, writeProjectNoteText } from './projectStore';
import {
  collectMeetingTraces,
  describeTraceRemoval,
  removeMeetingTracesFromText,
  transplantMeetingTracesToText,
  type MeetingTraces,
} from './traces';

export interface AssignProjectResult {
  meetingPath: string;
  project: string;
  /** True when the project note was created by this call. */
  created: boolean;
  context: ContextWriteResult | null;
  written: string[];
  warnings: string[];
}

export interface MoveMeetingResult extends AssignProjectResult {
  /** Project the meeting left (null = it was Unsorted). */
  from: string | null;
  /** The meeting is now Unsorted. */
  unfiled: boolean;
  /** `describeTraceRemoval` lines for `from`. */
  removal: string[];
  /** `from` was auto-created and now links no meeting. */
  fromNowEmptyAuto: boolean;
}

const isUnsorted = (p: string): boolean => normalizeForCompare(p) === normalizeForCompare(UNSORTED_PROJECT);

function emptyResult(meetingPath: string, project: string): AssignProjectResult {
  return { meetingPath, project, created: false, context: null, written: [], warnings: [] };
}

/**
 * Files a meeting into a project: (optionally) patches the meeting's `project`, then adds the meeting's decisions,
 * actions and link to the project context from the stored canonical. The FIRST filing asks the model for a
 * project-state proposal (like a normal run); re-running on a meeting the project already links makes no model call and
 * changes no state: it only re-syncs decisions, actions, link and pack deterministically.
 * `traces` (a move): when the old project linked the meeting, only the actions and decisions that still were there are
 * carried over, so items the user deleted on the project side do not come back.
 */
async function fileIntoProject(
  deps: NotesDeps,
  doc: MeetingDoc,
  meetingPath: string,
  project: string,
  opts: { setProject: boolean; traces?: MeetingTraces | null },
): Promise<AssignProjectResult> {
  const { vault, config } = deps;
  const root = normalizeRoot(config.rootFolder);
  const written: string[] = [];
  const warnings: string[] = [];
  if (opts.setProject) {
    const r = await setMeetingProject(vault, meetingPath, project, { clearAuto: true });
    written.push(...r.written);
  }

  const c = doc.canonical;
  let summary: MeetingSummary | null =
    c && c.origin.kind !== 'placeholder' && c.format === 'structured' ? c.summary : null;
  const traces = opts.traces;
  if (summary && traces && traces.linked) {
    const ids = new Set(traces.actions.map((a) => a.id));
    const texts = new Set(traces.decisions.map((d) => normalizeForCompare(d.text)));
    summary = {
      ...summary,
      actionItems: summary.actionItems.filter((a) => ids.has(a.id)),
      decisions: summary.decisions.filter((d) => texts.has(normalizeForCompare(d.text))),
    };
  }
  const meetingDate = doc.frontmatter.date || (/^\d{4}-\d{2}-\d{2}/.exec(doc.name)?.[0] ?? '') || localDate(deps.now());
  const before = await readProjectContext(vault, root, project);
  const alreadyLinked = before !== null && before.meetings.some((m) => m.name === doc.name);
  const derived = summary ? summary.actionItems : [];
  const ctx = await runContextStage(deps, {
    project,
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

  return { meetingPath, project, created: ctx.created, context: ctx.context, written, warnings };
}

/** Files a meeting into a project (existing, or a new name). Moving between two real projects is supported. */
export async function assignMeetingProject(
  deps: NotesDeps,
  meetingPath: string,
  project: string,
): Promise<AssignProjectResult> {
  const clean = sanitizeFileName(project.trim(), 60, '');
  if (clean === '' || isUnsorted(clean)) {
    throw new InvalidInputError('프로젝트 이름이 비어 있거나 미분류(Unsorted)입니다.');
  }
  return moveMeetingProject(deps, meetingPath, project);
}

/**
 * Moves a meeting to another project, files an Unsorted one, or (target Unsorted) takes it out of its project.
 * The old project loses the meeting's traces (actions, decisions, link, the completions it caused, its state when it was
 * current); the new project gets its actions and decisions with their project-side state. Every step is idempotent and
 * a `moving_from` marker in the meeting frontmatter stays until the last step, so calling this again finishes an
 * interrupted move.
 */
export async function moveMeetingProject(
  deps: NotesDeps,
  meetingPath: string,
  target: string,
): Promise<MoveMeetingResult> {
  const { vault, config } = deps;
  const root = normalizeRoot(config.rootFolder);
  const now = deps.now();
  const doc = await readMeetingDoc(vault, meetingPath);
  const name = doc.name;

  const wanted = target.trim();
  const key = normalizeForCompare(wanted);
  const wantUnsorted = key === normalizeForCompare(UNSORTED_PROJECT);
  const existing = wantUnsorted ? undefined : (await listProjects(vault, root)).find((p) => normalizeForCompare(p) === key);
  const dest = wantUnsorted ? UNSORTED_PROJECT : (existing ?? sanitizeFileName(wanted, 60, ''));
  if (dest === '') throw new InvalidInputError('프로젝트 이름이 비어 있습니다.');

  const curRaw = doc.frontmatter.project?.trim() ?? '';
  const cur = curRaw !== '' && !isUnsorted(curRaw) ? curRaw : null;
  const pending = doc.frontmatter.movingFrom?.trim() || null;
  const base = (r: AssignProjectResult, from: string | null): MoveMeetingResult => ({
    ...r,
    from,
    unfiled: wantUnsorted,
    removal: [],
    fromNowEmptyAuto: false,
  });

  if (pending === null && cur === null) {
    if (wantUnsorted) return base(emptyResult(meetingPath, UNSORTED_PROJECT), null);
    return base(await fileIntoProject(deps, doc, meetingPath, dest, { setProject: true }), null);
  }
  if (pending === null && cur !== null && normalizeForCompare(cur) === normalizeForCompare(dest)) {
    if (wantUnsorted) return base(emptyResult(meetingPath, UNSORTED_PROJECT), null);
    return base(await fileIntoProject(deps, doc, meetingPath, cur, { setProject: false }), cur);
  }

  // an unfinished move must be finished first; picking another target would leave the traces in the half-way project
  if (pending !== null && normalizeForCompare(dest) !== normalizeForCompare(cur ?? UNSORTED_PROJECT)) {
    throw new InvalidInputError('이전 프로젝트 이동이 끝나지 않았습니다. 먼저 ‘마저 옮기기’를 눌러 주세요.');
  }

  const from = (pending ?? cur) as string;
  const written: string[] = [];
  const warnings: string[] = [];
  const pushW = (list: string[]): void => {
    for (const w of list) if (!written.includes(w)) written.push(w);
  };

  let traces: MeetingTraces | null = null;
  let removal: string[] = [];
  let fromNowEmptyAuto = false;
  let created = false;
  const sameProject = normalizeForCompare(from) === normalizeForCompare(dest);
  const fromPath = projectNotePath(root, from);
  const fromText = sameProject ? null : await vault.read(fromPath);
  // validate both notes BEFORE the marker is written: a malformed note must not leave the meeting stuck half-way
  if (fromText !== null) traces = collectMeetingTraces(fromText, name, fromPath);
  if (!wantUnsorted) {
    const destPath0 = projectNotePath(root, dest);
    const destText0 = await vault.read(destPath0);
    if (destText0 !== null) findBlocks(destText0, destPath0);
  }
  if (fromText === null && !sameProject) {
    warnings.push(`원래 프로젝트 노트(‘${from}’)를 찾지 못해 그쪽은 정리하지 않았습니다.`);
  }

  // 6. commit marker, one frontmatter write
  const marker = await setMeetingProject(vault, meetingPath, dest, { movingFrom: from, clearAuto: true });
  pushW(marker.written);

  // 8. carry the old project's state of this meeting over to the target
  if (!wantUnsorted) {
    if (traces !== null) {
      const ensured = await ensureProjectNote(vault, root, dest, now);
      created = ensured.created;
      pushW(ensured.written);
      const destPath = projectNotePath(root, dest);
      const destText = await vault.read(destPath);
      if (destText !== null) {
        const t = transplantMeetingTracesToText(destText, traces, destPath);
        if (t.changed) {
          await writeProjectNoteText(vault, destPath, t.text, written);
          pushW([destPath]);
        }
      }
    }
  }

  // 10-11. file into the target (links, last_meeting, ONE state proposal, pack) BEFORE the old project is cleaned, so a
  // resumed move still knows what the old project held and never resurrects deleted or pruned items
  let result: AssignProjectResult;
  if (wantUnsorted) {
    result = emptyResult(meetingPath, UNSORTED_PROJECT);
  } else {
    result = await fileIntoProject(deps, doc, meetingPath, dest, { setProject: false, traces });
    result.created = result.created || created;
    if (result.context === null) {
      // the target was not updated: keep the marker and the old project as they are, the retry finishes the move
      warnings.push(...result.warnings);
      pushW(result.written);
      warnings.push(`‘${dest}’ 프로젝트 노트를 갱신하지 못해 이동을 마치지 못했습니다. 회의 화면의 ‘마저 옮기기’로 다시 시도해 주세요.`);
      return {
        meetingPath,
        project: dest,
        created: result.created,
        context: null,
        written,
        warnings,
        from,
        unfiled: wantUnsorted,
        removal,
        fromNowEmptyAuto,
      };
    }
    if (doc.canonical?.origin.kind === 'pipeline' && doc.canonical.origin.source !== 'minutes') {
      warnings.push(`요약은 ‘${from}’ 프로젝트 맥락을 참고해 만들어졌습니다. 내용이 어색하면 회의를 다시 정리해 주세요.`);
    }
  }
  warnings.push(...result.warnings);
  pushW(result.written);

  // 9. take the traces out of the old project (re-read it: it may have been written while the target was filed)
  if (fromText !== null) {
    const freshText = (await vault.read(fromPath)) ?? fromText;
    const r = removeMeetingTracesFromText(freshText, name, 'move', config, now, fromPath);
    if (r.changed) {
      await writeProjectNoteText(vault, fromPath, r.text, written);
      pushW([fromPath]);
    }
    removal = describeTraceRemoval(from, r.report, 'move');
    try {
      const pack = await writeContextPack(vault, config, from, now);
      pushW(pack.written);
    } catch (e) {
      if (!(e instanceof NotesError)) throw e;
      warnings.push(`‘${from}’ 컨텍스트 팩 갱신 실패: ${e.message}`);
    }
    const fromAuto = parseFrontmatter(r.text).data['auto_created'] === true;
    const left = await readProjectContext(vault, root, from);
    fromNowEmptyAuto = fromAuto && left !== null && left.meetings.length === 0;
  }
  if (fromText !== null || wantUnsorted) {
    const idx = await runIndexStage(deps);
    warnings.push(...idx.warnings);
    pushW(idx.written);
  }

  // 12. remove the marker: the last write
  const done = await setMeetingProject(vault, meetingPath, dest, { movingFrom: null });
  pushW(done.written);

  return {
    meetingPath,
    project: dest,
    created: result.created,
    context: result.context,
    written,
    warnings,
    from,
    unfiled: wantUnsorted,
    removal,
    fromNowEmptyAuto,
  };
}
