import {
  assignMeetingProject as assignInContext,
  listUnsortedMeetings,
  GLOSSARY_TEMPLATE_LINE,
  moveMeetingProject,
  runIndexStage,
  readProjectContext,
  rebuildProjectRegistry,
  type AssignProjectResult,
  type MoveMeetingResult,
} from '../context';
import {
  InvalidInputError,
  contextPackPath,
  normalizeRoot,
  noteNameFromPath,
  parseFrontmatter,
  projectNotePath,
  type MeetingRef,
} from '../vault';
import { syncMeetingReviewProject } from '../review/store';
import { notesConfig, type AppDeps } from './deps';
import { ensureScaffold } from './finalize';

let meetingOpChain: Promise<unknown> = Promise.resolve();
let meetingOpsInFlight = 0;

/** True while a serialised meeting operation (move, assign, delete, rename) is running or queued. */
export function meetingOpBusy(): boolean {
  return meetingOpsInFlight > 0;
}

/**
 * Runs meeting-note edits that touch project notes (assign, move, delete, title) one after another, so two of them
 * never interleave their read-modify-write cycles. The chain keeps going after a rejection.
 * An operation must never call another wrapped function (the chain is not re-entrant: it would deadlock), and
 * `meetingOpBusy()` keeps new runs from starting meanwhile.
 */
export function serialMeetingOp<T>(fn: () => Promise<T>): Promise<T> {
  meetingOpsInFlight += 1;
  const run = meetingOpChain.then(fn, fn);
  meetingOpChain = run.catch(() => undefined);
  void meetingOpChain.then(() => {
    meetingOpsInFlight -= 1;
  });
  return run;
}

/** Moves a meeting to another project (or files an Unsorted one; target Unsorted unfiles it). Serialised. */
export async function moveMeetingToProject(deps: AppDeps, meetingPath: string, target: string): Promise<MoveMeetingResult> {
  const scaffold = await ensureScaffold(deps);
  const r = await serialMeetingOp(() =>
    moveMeetingProject(
      { vault: deps.vault, llm: deps.llm, config: notesConfig(deps.settings), now: deps.now },
      meetingPath,
      target,
    ),
  );
  if (scaffold.error) r.warnings.unshift(`초기 설정(폴더/안내 파일) 생성 실패: ${scaffold.error}`);
  await syncReviewAfterMove(deps, meetingPath, r.project, r);
  return r;
}

/** Files an Unsorted (inbox) meeting into a project (existing, or a new name) afterwards. */
export async function assignMeetingToProject(
  deps: AppDeps,
  meetingPath: string,
  project: string,
): Promise<AssignProjectResult> {
  const scaffold = await ensureScaffold(deps);
  const r = await serialMeetingOp(() =>
    assignInContext(
      { vault: deps.vault, llm: deps.llm, config: notesConfig(deps.settings), now: deps.now },
      meetingPath,
      project,
    ),
  );
  if (scaffold.error) r.warnings.unshift(`초기 설정(폴더/안내 파일) 생성 실패: ${scaffold.error}`);
  await syncReviewAfterMove(deps, meetingPath, r.project, r);
  return r;
}

/** The review signal note follows a filed or moved meeting; its own project's radar drops it (never fatal). */
async function syncReviewAfterMove(
  deps: AppDeps,
  meetingPath: string,
  project: string,
  r: { written: string[]; warnings: string[] },
): Promise<void> {
  try {
    const rv = await syncMeetingReviewProject(
      deps.vault,
      deps.settings.rootFolder,
      noteNameFromPath(meetingPath),
      project,
      deps.settings.reviewIntel?.myProjects ?? [], // legacy fallback; the vault note decides when it exists
      deps.now(),
    );
    for (const w of rv.written) if (!r.written.includes(w)) r.written.push(w);
    r.warnings.push(...rv.warnings);
  } catch (e) {
    r.warnings.push(`리뷰 신호 노트를 새 프로젝트에 맞추지 못했습니다: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** Meetings that are not filed into a project yet, newest first. */
export async function listInboxMeetings(deps: AppDeps): Promise<MeetingRef[]> {
  return listUnsortedMeetings(deps.vault, notesConfig(deps.settings), deps.now());
}

/**
 * Moves an automatically created project that no longer has a meeting to the trash (note and context pack). The
 * condition is checked again here: `auto_created`, no linked meeting, and nothing the user may have added (no action at all,
 * no decision, a glossary that is empty or only the template); otherwise nothing is touched.
 */
export function trashEmptyAutoProject(deps: AppDeps, project: string): Promise<{ trashed: string[]; written: string[] }> {
  return serialMeetingOp(async () => {
    if (!deps.vault.trash) throw new InvalidInputError('이 환경에서는 휴지통으로 옮길 수 없습니다.');
    const config = notesConfig(deps.settings);
    const root = normalizeRoot(config.rootFolder);
    const path = projectNotePath(root, project);
    const text = await deps.vault.read(path);
    if (text === null || parseFrontmatter(text).data['auto_created'] !== true) return { trashed: [], written: [] };
    const ctx = await readProjectContext(deps.vault, root, project);
    if (!ctx || ctx.meetings.length > 0 || ctx.actions.length > 0 || ctx.decisions.length > 0) return { trashed: [], written: [] };
    if (ctx.glossary.split(/\r?\n/).some((l) => l.trim() !== '' && l.trim() !== GLOSSARY_TEMPLATE_LINE)) {
      return { trashed: [], written: [] };
    }
    const trashed: string[] = [];
    for (const p of [path, contextPackPath(root, project)]) {
      if (await deps.vault.exists(p)) {
        await deps.vault.trash(p);
        trashed.push(p);
      }
    }
    // the project folder goes too, but only when nothing is left in it (never a recursive delete)
    if (trashed.length > 0 && deps.vault.rmdirIfEmpty) {
      try {
        await deps.vault.rmdirIfEmpty(path.slice(0, path.lastIndexOf('/')));
      } catch {
        /* an empty folder left behind is harmless */
      }
    }
    const reg = await rebuildProjectRegistry(deps.vault, config, deps.now());
    // the Index must not keep a link to the trashed project note
    const idx = await runIndexStage({ vault: deps.vault, llm: deps.llm, config, now: deps.now });
    return { trashed, written: [...reg.written, ...idx.written.filter((w) => !reg.written.includes(w))] };
  });
}
