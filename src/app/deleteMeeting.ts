import {
  collectMeetingTraces,
  describeTraceRemoval,
  readProjectContext,
  removeMeetingTracesFromText,
  runIndexStage,
  writeContextPack,
  writeProjectNoteText,
} from '../context';
import {
  InvalidInputError,
  NotesError,
  UNSORTED_PROJECT,
  normalizeForCompare,
  normalizeRoot,
  parseFrontmatter,
  projectNotePath,
  readMeetingDoc,
  transcriptPathsOf,
  unwikilink,
} from '../vault';
import type { MeetingDoc } from '../vault';
import type { VaultAdapter } from '../types';
import { removeMeetingReview } from '../review/store';
import { notesConfig, type AppDeps } from './deps';
import { serialMeetingOp } from './assignProject';

export interface DeleteMeetingResult {
  /** Paths moved to the trash (transcript notes first, the meeting note last). */
  trashed: string[];
  /** Project notes, packs and index files that were rewritten. */
  written: string[];
  warnings: string[];
  /** Plain-language lines about what was taken out of the projects. */
  removal: string[];
  /** Projects that were cleaned. */
  projects: string[];
  /** Projects that were created automatically and now link no meeting. */
  emptyAutoProjects: string[];
}

function projectsOf(doc: MeetingDoc): string[] {
  const out: string[] = [];
  for (const p of [doc.frontmatter.project, doc.frontmatter.movingFrom]) {
    const v = p?.trim() ?? '';
    if (v === '' || normalizeForCompare(v) === normalizeForCompare(UNSORTED_PROJECT)) continue;
    if (!out.some((x) => normalizeForCompare(x) === normalizeForCompare(v))) out.push(v);
  }
  return out;
}

/** The transcript notes of this meeting that really belong to it (type transcript, linking back to the meeting). */
async function ownTranscripts(
  vault: VaultAdapter,
  root: string,
  doc: MeetingDoc,
  meetingText: string,
): Promise<{ own: string[]; foreign: string[] }> {
  const own: string[] = [];
  const foreign: string[] = [];
  for (const p of transcriptPathsOf(root, doc, meetingText)) {
    const text = await vault.read(p);
    if (text === null) continue;
    const fm = parseFrontmatter(text).data;
    const meeting = typeof fm['meeting'] === 'string' ? unwikilink(fm['meeting'] as string) : '';
    if (fm['type'] === 'transcript' && meeting === doc.name) own.push(p);
    else foreign.push(p);
  }
  return { own, foreign };
}

/** Numbers for the confirm text; read-only. */
export async function describeMeetingDeletion(
  deps: AppDeps,
  meetingPath: string,
): Promise<{ title: string; transcriptCount: number; project: string | null; actions: number; decisions: number }> {
  const root = normalizeRoot(notesConfig(deps.settings).rootFolder);
  const text = await deps.vault.read(meetingPath);
  const doc = await readMeetingDoc(deps.vault, meetingPath);
  const { own } = await ownTranscripts(deps.vault, root, doc, text ?? '');
  const projects = projectsOf(doc);
  let actions = 0;
  let decisions = 0;
  for (const p of projects) {
    const t = await deps.vault.read(projectNotePath(root, p));
    if (t === null) continue;
    try {
      const tr = collectMeetingTraces(t, doc.name);
      actions += tr.actions.length;
      decisions += tr.decisions.length;
    } catch {
      /* unparseable project note: counted as nothing */
    }
  }
  return {
    title: doc.frontmatter.title !== '' ? doc.frontmatter.title : doc.name,
    transcriptCount: own.length,
    project: projects[0] ?? null,
    actions,
    decisions,
  };
}

/**
 * Deletes a meeting: takes its traces out of the project(s) first (so an interruption never leaves project traces of a
 * note that is already gone), forgets the plugin data of its recording, moves its transcript notes and finally the
 * meeting note to the trash. Calling it again finishes an interrupted delete. People notes and other meetings are
 * not touched.
 */
export function deleteMeeting(deps: AppDeps, meetingPath: string): Promise<DeleteMeetingResult> {
  return serialMeetingOp(() => deleteMeetingNow(deps, meetingPath));
}

async function deleteMeetingNow(deps: AppDeps, meetingPath: string): Promise<DeleteMeetingResult> {
  const { vault, jobs, audioCache } = deps;
  if (!vault.trash) throw new InvalidInputError('이 환경에서는 휴지통으로 옮길 수 없습니다.');
  const config = notesConfig(deps.settings);
  const root = normalizeRoot(config.rootFolder);
  const now = deps.now();
  const text = (await vault.read(meetingPath)) ?? '';
  const doc = await readMeetingDoc(vault, meetingPath);
  const result: DeleteMeetingResult = { trashed: [], written: [], warnings: [], removal: [], projects: [], emptyAutoProjects: [] };

  // 3. project side
  for (const p of projectsOf(doc)) {
    const path = projectNotePath(root, p);
    const t = await vault.read(path);
    if (t === null) continue;
    const r = removeMeetingTracesFromText(t, doc.name, 'delete', config, now, path);
    if (r.changed) {
      await writeProjectNoteText(vault, path, r.text, result.written);
      result.written.push(path);
    }
    result.projects.push(p);
    result.removal.push(...describeTraceRemoval(p, r.report, 'delete'));
    try {
      const pack = await writeContextPack(vault, config, p, now);
      for (const w of pack.written) if (!result.written.includes(w)) result.written.push(w);
    } catch (e) {
      if (!(e instanceof NotesError)) throw e;
      result.warnings.push(`‘${p}’ 컨텍스트 팩 갱신 실패: ${e.message}`);
    }
    const left = await readProjectContext(vault, root, p);
    if (parseFrontmatter(r.text).data['auto_created'] === true && left !== null && left.meetings.length === 0) {
      result.emptyAutoProjects.push(p);
    }
  }

  // 4. plugin data of the recording
  try {
    const fps = new Set(await jobs.forgetProcessedNote(meetingPath));
    if (doc.frontmatter.fingerprint) fps.add(doc.frontmatter.fingerprint);
    for (const fp of fps) {
      const job = await jobs.loadJob(fp);
      if (job === null || job.completedAt !== undefined || job.notes.includes(meetingPath)) {
        await jobs.deleteJob(fp);
        await audioCache?.remove(fp);
      }
    }
  } catch (e) {
    result.warnings.push(`녹음 작업 기록을 정리하지 못했습니다: ${e instanceof Error ? e.message : String(e)}`);
  }

  // 5. transcript notes
  const { own, foreign } = await ownTranscripts(vault, root, doc, text);
  for (const p of foreign) {
    const name = p.slice(p.lastIndexOf('/') + 1).replace(/\.md$/, '');
    result.warnings.push(`전사 노트 ‘${name}’는 다른 회의와 연결돼 있어 지우지 않았습니다.`);
  }
  for (const p of own) {
    await vault.trash(p);
    result.trashed.push(p);
  }

  // 6. the meeting note
  await vault.trash(meetingPath);
  result.trashed.push(meetingPath);

  // 6b. review intelligence: signal note, radar entries, pre-review comparison; aggregates rebuilt (never fatal)
  try {
    const rv = await removeMeetingReview(vault, config.rootFolder, doc.name, now);
    result.trashed.push(...rv.trashed);
    for (const w of rv.written) if (!result.written.includes(w)) result.written.push(w);
    result.warnings.push(...rv.warnings);
  } catch (e) {
    result.warnings.push(`리뷰 신호를 정리하지 못했습니다: ${e instanceof Error ? e.message : String(e)}`);
  }

  // 7. index
  const idx = await runIndexStage({ vault, llm: deps.llm, config, now: deps.now });
  result.warnings.push(...idx.warnings);
  for (const w of idx.written) if (!result.written.includes(w)) result.written.push(w);
  return result;
}
