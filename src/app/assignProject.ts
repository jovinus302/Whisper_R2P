import {
  assignMeetingProject as assignInContext,
  listUnsortedMeetings,
  moveMeetingProject,
  openActions,
  readProjectContext,
  rebuildProjectRegistry,
  type AssignProjectResult,
  type MoveMeetingResult,
} from '../context';
import {
  InvalidInputError,
  contextPackPath,
  normalizeRoot,
  parseFrontmatter,
  projectNotePath,
  type MeetingRef,
} from '../vault';
import { notesConfig, type AppDeps } from './deps';
import { ensureScaffold } from './finalize';

let meetingOpChain: Promise<unknown> = Promise.resolve();

/**
 * Runs meeting-note edits that touch project notes (assign, move, delete, title) one after another, so two of them
 * never interleave their read-modify-write cycles. The chain keeps going after a rejection.
 */
export function serialMeetingOp<T>(fn: () => Promise<T>): Promise<T> {
  const run = meetingOpChain.then(fn, fn);
  meetingOpChain = run.catch(() => undefined);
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
  return r;
}

/** Meetings that are not filed into a project yet, newest first. */
export async function listInboxMeetings(deps: AppDeps): Promise<MeetingRef[]> {
  return listUnsortedMeetings(deps.vault, notesConfig(deps.settings), deps.now());
}

/**
 * Moves an automatically created project that no longer has a meeting to the trash (note and context pack). The
 * condition is checked again here: `auto_created`, no linked meeting and no open action; otherwise nothing is touched.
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
    if (!ctx || ctx.meetings.length > 0 || openActions(ctx).length > 0) return { trashed: [], written: [] };
    const trashed: string[] = [];
    for (const p of [path, contextPackPath(root, project)]) {
      if (await deps.vault.exists(p)) {
        await deps.vault.trash(p);
        trashed.push(p);
      }
    }
    const reg = await rebuildProjectRegistry(deps.vault, config, deps.now());
    return { trashed, written: reg.written };
  });
}
