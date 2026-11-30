import { assignMeetingProject as assignInContext, listUnsortedMeetings, type AssignProjectResult } from '../context';
import type { MeetingRef } from '../vault';
import { notesConfig, type AppDeps } from './deps';
import { ensureScaffold } from './finalize';

/** Files an Unsorted (inbox) meeting into a project (existing, or a new name) afterwards. */
export async function assignMeetingToProject(
  deps: AppDeps,
  meetingPath: string,
  project: string,
): Promise<AssignProjectResult> {
  const scaffold = await ensureScaffold(deps);
  const r = await assignInContext(
    { vault: deps.vault, llm: deps.llm, config: notesConfig(deps.settings), now: deps.now },
    meetingPath,
    project,
  );
  if (scaffold.error) r.warnings.unshift(`초기 설정(폴더/안내 파일) 생성 실패: ${scaffold.error}`);
  return r;
}

/** Meetings that are not filed into a project yet, newest first. */
export async function listInboxMeetings(deps: AppDeps): Promise<MeetingRef[]> {
  return listUnsortedMeetings(deps.vault, notesConfig(deps.settings), deps.now());
}
