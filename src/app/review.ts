/** Review Intelligence for the UI: the radar read model, "my projects", pre-reviews and the backfill over old meetings. */
import { listProjects } from '../context/projectStore';
import {
  UNSORTED_PROJECT,
  intelligencePaths,
  listMeetings,
  normalizeRoot,
  readMeetingDoc,
  readTranscriptForMeeting,
  signalNotePath,
  type NotesConfig,
} from '../vault';
import {
  aggregateCriteria,
  effectiveMyProjects,
  isBlankNote,
  liveSignalNotes,
  listPreReviews,
  makePreReview,
  readInsightEntries,
  readMyProjects,
  runReviewStage,
  sameProject,
  serialReviewOp,
  writeMyProjects,
  type CriterionStat,
  type InsightEntry,
  type ParsedPreReview,
  type PreReviewResult,
} from '../review';
import { readKinds, readUserNames } from '../kinds/store';
import { kindEvidence, kindEvidenceFromNames } from '../kinds/rules';
import type { MeetingKindDef } from '../kinds/model';
import { reviewKindContext } from '../review/kindHints';
import { notesConfig, type AppDeps } from './deps';
import { recordingVault, type UndoRecord } from './undo';

export interface RadarProject {
  project: string;
  /** The project note exists. */
  exists: boolean;
  insightPath: string;
  /** Newest source meeting first. */
  entries: InsightEntry[];
  latestPreReview: ParsedPreReview | null;
  /** The radar note could not be read (broken markers); entries are then empty. */
  error: string | null;
}

export interface RadarModel {
  enabled: boolean;
  myProjects: RadarProject[];
  /** Every existing project (for picking "my projects"). */
  projects: string[];
  /** Most used first. */
  criteria: CriterionStat[];
  criteriaPath: string;
  criteriaExists: boolean;
  signalNotes: number;
  warnings: string[];
}

function rootOf(deps: AppDeps): string {
  return normalizeRoot(notesConfig(deps.settings).rootFolder);
}

function notesDeps(deps: AppDeps, cfg: NotesConfig = notesConfig(deps.settings)) {
  return { vault: deps.vault, llm: deps.llm, config: cfg, now: deps.now };
}

/** "My projects" from the vault note (shared by every device), or the legacy device-local list before migration. */
export function myProjectsOf(deps: AppDeps): Promise<string[]> {
  return effectiveMyProjects(deps.vault, rootOf(deps), deps.settings.reviewIntel?.myProjects ?? []);
}

/** Every note is read on its own: one broken note becomes an error row, never a failed screen. */
export async function loadRadar(deps: AppDeps): Promise<RadarModel> {
  const root = rootOf(deps);
  const ri = deps.settings.reviewIntel;
  const projects = await listProjects(deps.vault, root);
  const live = await liveSignalNotes(deps.vault, root);
  const pres = await listPreReviews(deps.vault, root);
  const warnings = [...live.warnings];
  const mine: RadarProject[] = [];
  for (const p of await myProjectsOf(deps)) {
    let r: { path: string; entries: InsightEntry[]; error: string | null };
    try {
      r = await readInsightEntries(deps.vault, root, p);
    } catch (e) {
      r = { path: '', entries: [], error: e instanceof Error ? e.message : String(e) };
    }
    if (r.error !== null) warnings.push(`리뷰 레이더 노트를 읽지 못했습니다 (${r.path}): ${r.error}`);
    mine.push({
      project: p,
      exists: projects.some((x) => sameProject(x, p)),
      insightPath: r.path,
      entries: r.entries,
      latestPreReview: pres.find((x) => sameProject(x.project, p)) ?? null,
      error: r.error,
    });
  }
  const criteriaPath = intelligencePaths(root).criteria;
  return {
    enabled: ri?.enabled !== false,
    myProjects: mine,
    projects,
    criteria: aggregateCriteria(live.notes),
    criteriaPath,
    criteriaExists: await deps.vault.exists(criteriaPath),
    signalNotes: live.notes.length,
    warnings,
  };
}

/**
 * Saves the user's own projects (trimmed, duplicates and Unsorted dropped) into the vault note every device reads.
 * The legacy device-local copy is cleared so it can never come back over the note.
 */
export async function setMyProjects(deps: AppDeps, projects: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const p of projects) {
    const t = p.trim();
    if (t !== '' && t !== UNSORTED_PROJECT && !out.some((x) => sameProject(x, t))) out.push(t);
  }
  const root = rootOf(deps);
  await serialReviewOp(() => writeMyProjects(deps.vault, root, out, deps.now()));
  await clearLegacyMyProjects(deps);
  return out;
}

async function clearLegacyMyProjects(deps: AppDeps): Promise<void> {
  const cur = deps.settings.reviewIntel;
  if (!cur || cur.myProjects.length === 0) return;
  deps.settings.reviewIntel = { ...cur, myProjects: [] };
  await deps.persistSettings?.();
}

/**
 * One-time move of the device-local "my projects" (settings of earlier builds) into the vault note. When the note
 * already exists (another device migrated first, or the user chose there), the note wins and the local copy is dropped.
 * Returns true when the note was written.
 */
export async function migrateMyProjects(deps: AppDeps): Promise<boolean> {
  const legacy = deps.settings.reviewIntel?.myProjects ?? [];
  if (legacy.length === 0) return false;
  const root = rootOf(deps);
  const wrote = await serialReviewOp(async () => {
    if ((await readMyProjects(deps.vault, root)).exists) return false;
    await writeMyProjects(deps.vault, root, legacy, deps.now());
    return true;
  });
  await clearLegacyMyProjects(deps);
  return wrote;
}

/** Existing project names (for picking "my projects" and the pre-review command). */
export function listProjectNames(deps: AppDeps): Promise<string[]> {
  return listProjects(deps.vault, rootOf(deps));
}

export function createPreReview(deps: AppDeps, project: string): Promise<PreReviewResult> {
  return makePreReview(notesDeps(deps), project);
}

// ---------------------------------------------------------------- backfill

export interface ReviewBackfillItem {
  path: string;
  name: string;
  title: string;
  date: string;
  project: string;
  /** A signal note already exists (running again replaces it). */
  hasSignals: boolean;
  skip: string | null;
}

const MINUTES_REVIEW_SKIP = '가져온 회의록은 리뷰 신호를 분석하지 않습니다';

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

/** Every meeting, newest first, with what the backfill would do. */
export async function previewReviewBackfill(
  deps: AppDeps,
  onProgress?: (i: number, n: number) => void,
  signal?: { cancelled: boolean },
): Promise<ReviewBackfillItem[]> {
  const root = rootOf(deps);
  const refs = await listMeetings(deps.vault, root, deps.now());
  const out: ReviewBackfillItem[] = [];
  for (let i = 0; i < refs.length; i++) {
    if (i % 5 === 0) {
      await tick();
      if (signal?.cancelled) return out;
    }
    onProgress?.(i + 1, refs.length);
    const ref = refs[i];
    // a blank (0-byte) signal note counts as missing: running the backfill writes it again
    const sigText = await deps.vault.read(signalNotePath(root, ref.name)).catch(() => null);
    const hasSignals = sigText !== null && !isBlankNote(sigText);
    try {
      const doc = await readMeetingDoc(deps.vault, ref.path);
      const c = doc.canonical;
      const skip =
        doc.frontmatter.sourceKind === 'minutes'
          ? MINUTES_REVIEW_SKIP
          : !c || c.origin.kind === 'placeholder' || c.markdown.trim() === ''
            ? '정리본이 없는 회의입니다'
            : null;
      out.push({
        path: ref.path,
        name: ref.name,
        title: doc.frontmatter.title !== '' ? doc.frontmatter.title : ref.name,
        date: ref.date,
        project: doc.frontmatter.project ?? UNSORTED_PROJECT,
        hasSignals,
        skip,
      });
    } catch {
      out.push({ path: ref.path, name: ref.name, title: ref.name, date: ref.date, project: UNSORTED_PROJECT, hasSignals, skip: '회의 노트를 읽지 못했습니다' });
    }
  }
  return out;
}

export interface ReviewBackfillResult {
  done: string[];
  failed: { path: string; reason: string }[];
  signals: number;
  insights: number;
  calls: number;
  warnings: string[];
  /** One undo record for every Intelligence note the batch wrote. */
  undo: UndoRecord | null;
}

/**
 * Runs the review stage over the chosen meetings, OLDEST first (criteria then accumulate in the order the reviews
 * happened). Runs even when the automatic stage is switched off in the settings: this is an explicit request.
 */
export async function runReviewBackfill(
  deps: AppDeps,
  paths: string[],
  onProgress?: (i: number, n: number) => void,
  signal?: { cancelled: boolean },
): Promise<ReviewBackfillResult> {
  const rec = recordingVault(deps.vault);
  const base = notesConfig(deps.settings);
  const cfg: NotesConfig = { ...base, reviewIntel: { enabled: true, myProjects: base.reviewIntel?.myProjects ?? [] } };
  const nd = { ...notesDeps(deps, cfg), vault: rec.vault };
  const root = normalizeRoot(cfg.rootFolder);
  const ordered = [...paths].sort();
  const res: ReviewBackfillResult = { done: [], failed: [], signals: 0, insights: 0, calls: 0, warnings: [], undo: null };
  const abort = { get aborted(): boolean { return signal?.cancelled === true; } };
  // the kinds list (role hints for the extraction), read once; a missing or unreadable note = the built-in list
  let kindDefs: readonly MeetingKindDef[] = [];
  let me: string[] = [];
  try {
    const k = await readKinds(rec.vault, root);
    kindDefs = k.kinds;
    me = await readUserNames(rec.vault, root, k); // Profile name + the note's `me`
  } catch {
    /* no hints */
  }
  for (let i = 0; i < ordered.length; i++) {
    if (signal?.cancelled) break;
    onProgress?.(i + 1, ordered.length);
    const path = ordered[i];
    try {
      const doc = await readMeetingDoc(rec.vault, path);
      const c = doc.canonical;
      if (doc.frontmatter.sourceKind === 'minutes') {
        res.failed.push({ path, reason: MINUTES_REVIEW_SKIP });
        continue;
      }
      if (!c || c.origin.kind === 'placeholder' || c.markdown.trim() === '') {
        res.failed.push({ path, reason: '정리본이 없는 회의입니다' });
        continue;
      }
      const transcript = await readTranscriptForMeeting(rec.vault, root, doc);
      const confirmedAttendees = doc.frontmatter.attendeesInferred ? [] : doc.frontmatter.attendees;
      const r = await runReviewStage(nd, {
        meetingNote: doc.name,
        meetingDate: doc.frontmatter.date,
        title: doc.frontmatter.title !== '' ? doc.frontmatter.title : doc.name,
        project: doc.frontmatter.project ?? UNSORTED_PROJECT,
        summaryText: c.markdown,
        transcript,
        signal: abort,
        kindContext: reviewKindContext(
          kindDefs,
          transcript ? kindEvidence(transcript, confirmedAttendees) : kindEvidenceFromNames([], confirmedAttendees),
          me,
          doc.frontmatter.meetingKind,
        ),
      });
      res.calls += r.calls;
      res.signals += r.signals;
      res.insights += r.insights;
      if (r.error !== null) res.failed.push({ path, reason: r.error });
      else {
        res.done.push(path);
        res.warnings.push(...r.warnings);
      }
    } catch (e) {
      res.failed.push({ path, reason: e instanceof Error ? e.message : String(e) });
    }
  }
  res.undo = rec.take(`리뷰 신호 추출 (회의 ${res.done.length}개)`, deps.now().getTime());
  return res;
}
