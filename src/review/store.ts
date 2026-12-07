/**
 * Vault I/O of the Review Intelligence notes. Every operation that writes goes through `serialReviewOp`, so the
 * pipeline, a backfill, a pre-review and delete/move cleanups never interleave their read-modify-write cycles.
 * Review operations never call `serialMeetingOp` (no deadlock with meeting operations that call into here).
 *
 * A hand-edited note with broken managed-block markers never stops the others: derived notes (criteria, reviewers,
 * a meeting's own signal note being rewritten) are regenerated, every other note is skipped with a warning.
 */
import type { VaultAdapter } from '../types';
import {
  NoteParseError,
  VaultWriteError,
  intelligencePaths,
  insightNotePath,
  localDateTime,
  meetingNotePath,
  normalizeRoot,
  parseFrontmatter,
  patchFrontmatter,
  renderFrontmatter,
  reviewerNotePath,
  signalNotePath,
  unwikilink,
  upgradeAiGuides,
} from '../vault';
import {
  aggregateCriteria,
  aggregateReviewers,
  CRITERIA_INTRO,
  renderCriteriaBlockContent,
  renderReviewerBlockContent,
  reviewerIntro,
  type AggregateNote,
  type CriterionStat,
} from './aggregate';
import {
  isUnsortedProject,
  sameProject,
  type InsightEntry,
  type ParsedPreReview,
  type ParsedSignalNote,
  type ReviewSignal,
  type SignalNoteData,
} from './model';
import {
  INSIGHT_INTRO,
  NOTE_TYPE,
  REVIEW_BLOCK,
  insightFrontmatter,
  parseInsightEntries,
  parsePreReviewNote,
  parseSignalNote,
  removeBlock,
  renderInsightBlockContent,
  renderSignalNote,
  updateSignalNoteText,
  upsertGeneratedNote,
} from './notes';

let chain: Promise<unknown> = Promise.resolve();

/** Runs Review Intelligence writes one after another; the chain keeps going after a rejection. Not re-entrant. */
export function serialReviewOp<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn, fn);
  chain = run.catch(() => undefined);
  return run;
}

function dirOf(path: string): string {
  const i = path.lastIndexOf('/');
  return i < 0 ? '' : path.slice(0, i);
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** True for a note with no content (a 0-byte file, or whitespace only): readers treat it as missing. */
export function isBlankNote(text: string | null): boolean {
  return text !== null && text.trim() === '';
}

const sameText = (a: string, b: string): boolean => a.replace(/\r\n/g, '\n') === b.replace(/\r\n/g, '\n');

/**
 * Every write of an Intelligence note goes through here. A blank text, or one without the note's managed block
 * (`block`), is never written (VaultWriteError -> a stage warning, the old file stays). The note is read back after the
 * write: a file that does not hold what was written (e.g. left empty by the adapter) is written once more, and a
 * second mismatch is a VaultWriteError, so a truncated note never passes silently.
 */
export async function writeFile(vault: VaultAdapter, path: string, text: string, written: string[], block?: string): Promise<void> {
  if (text.trim() === '') throw new VaultWriteError(path, [...written], new Error('empty content refused'));
  if (block !== undefined && !text.includes(`<!-- r2p:begin ${block} -->`)) {
    throw new VaultWriteError(path, [...written], new Error(`content without the ${block} block refused`));
  }
  for (let attempt = 1; ; attempt++) {
    try {
      await vault.mkdirp(dirOf(path));
      await vault.write(path, text);
    } catch (e) {
      throw new VaultWriteError(path, [...written], e);
    }
    const back = await readMaybe(vault, path);
    // null: the adapter cannot see the file yet; nothing to compare
    if (back === null || sameText(back, text)) break;
    if (attempt >= 2) throw new VaultWriteError(path, [...written], new Error(`read back ${back.length} chars instead of ${text.length}`));
  }
  if (!written.includes(path)) written.push(path);
}

/** Creates the Intelligence folder lazily (existing vaults) and upgrades an untouched AI guide. */
export async function ensureIntelligence(vault: VaultAdapter, root: string): Promise<string[]> {
  const p = intelligencePaths(root);
  try {
    await vault.mkdirp(p.dir);
  } catch {
    /* "already exists" or created by the first write below */
  }
  try {
    return await upgradeAiGuides(vault, root);
  } catch {
    return []; // the guide is a convenience: never fail the review stage for it
  }
}

async function readMaybe(vault: VaultAdapter, path: string): Promise<string | null> {
  try {
    return await vault.read(path);
  } catch {
    return null;
  }
}

async function listMd(vault: VaultAdapter, folder: string): Promise<string[]> {
  try {
    return (await vault.list(folder)).filter((f) => f.toLowerCase().endsWith('.md')).sort();
  } catch {
    return [];
  }
}

/**
 * Writes a note the plugin can always rebuild whole (criteria, reviewer profile, a meeting's signal note on
 * (re)process). `make(existing)` patches the existing text; when that throws NoteParseError (hand-broken markers) the
 * note is made fresh instead. The broken file goes to the trash first when the vault can do that (the user's own text
 * outside the block stays recoverable there); otherwise it is overwritten. Either way a warning says so.
 */
async function writeRebuildable(
  vault: VaultAdapter,
  path: string,
  existing: string | null,
  make: (existing: string | null) => string | null,
  written: string[],
  warnings: string[],
  block: string,
): Promise<void> {
  // a blank file (e.g. left empty by an interrupted write) holds nothing to keep: it is made fresh
  if (isBlankNote(existing)) existing = null;
  let text: string | null;
  try {
    text = make(existing);
  } catch (e) {
    if (!(e instanceof NoteParseError) || existing === null) throw e;
    text = make(null);
    if (text === null) return;
    if (vault.trash) {
      try {
        await vault.trash(path);
        warnings.push(`관리 블록이 깨진 노트를 새로 만들었습니다 (이전 내용은 휴지통): ${path}`);
      } catch {
        warnings.push(`관리 블록이 깨진 노트를 새로 만들었습니다 (이전 내용을 휴지통으로 옮기지 못해 덮어씀): ${path}`);
      }
    } else {
      warnings.push(`관리 블록이 깨진 노트를 새로 만들었습니다 (이전 내용은 덮어씀): ${path}`);
    }
  }
  if (text !== null) await writeFile(vault, path, text, written, block);
}

// ---------------------------------------------------------------- my projects

/** The user's own projects live in a vault note, so every device that syncs the vault agrees on them. */
export const MY_PROJECTS_TYPE = 'review-my-projects';

const MY_PROJECTS_BODY =
  '# 리뷰 레이더: 내 프로젝트\n\n' +
  '내가 맡은 프로젝트 목록입니다 (위 `projects`). 다른 프로젝트의 리뷰에서 나온 지적을 이 프로젝트들 기준으로 정리해 ' +
  '리뷰 레이더에 보여 줍니다. 볼트를 동기화하는 모든 기기가 이 노트를 함께 씁니다. 설정 탭이나 리뷰 레이더 화면에서 고칠 수 있습니다.\n';

export interface MyProjectsRead {
  projects: string[];
  /** The note exists and is ours (then it is the source of truth, even when empty). */
  exists: boolean;
  warning: string | null;
}

function cleanProjectList(list: string[]): string[] {
  const out: string[] = [];
  for (const p of list) {
    const t = unwikilink(p).replace(/\s+/g, ' ').trim();
    if (t === '' || isUnsortedProject(t) || out.some((x) => sameProject(x, t))) continue;
    out.push(t);
  }
  return out;
}

export async function readMyProjects(vault: VaultAdapter, root: string): Promise<MyProjectsRead> {
  const path = intelligencePaths(root).myProjects;
  const text = await readMaybe(vault, path);
  if (text === null) return { projects: [], exists: false, warning: null };
  const fm = parseFrontmatter(text).data;
  if (fm['type'] !== MY_PROJECTS_TYPE) return { projects: [], exists: false, warning: `내 프로젝트 노트의 type이 다릅니다: ${path}` };
  const v = fm['projects'];
  const list = Array.isArray(v) ? v : typeof v === 'string' && v.trim() !== '' ? [v] : [];
  return { projects: cleanProjectList(list), exists: true, warning: null };
}

/** Writes the list (cleaned) into the note; the rest of the note is kept. Returns the paths written. */
export async function writeMyProjects(vault: VaultAdapter, root: string, projects: string[], now: Date): Promise<string[]> {
  const path = intelligencePaths(root).myProjects;
  const list = cleanProjectList(projects);
  const existing = await readMaybe(vault, path);
  const fm: Array<[string, string | string[]]> = [
    ['type', MY_PROJECTS_TYPE],
    ['projects', list],
    ['updated', localDateTime(now)],
  ];
  const text =
    existing !== null && parseFrontmatter(existing).present ? patchFrontmatter(existing, fm) : renderFrontmatter(fm) + '\n' + MY_PROJECTS_BODY + (existing ?? '');
  const written: string[] = [];
  if (text !== existing) await writeFile(vault, path, text, written);
  return written;
}

/**
 * "My projects" as everything should see them: the vault note when it exists, else the device-local legacy list
 * (settings of a version before the note), else none.
 */
export async function effectiveMyProjects(vault: VaultAdapter, root: string, legacy: string[]): Promise<string[]> {
  const r = await readMyProjects(vault, root);
  return r.exists ? r.projects : cleanProjectList(legacy);
}

// ---------------------------------------------------------------- signal notes

export async function readSignalNote(vault: VaultAdapter, root: string, meeting: string): Promise<ParsedSignalNote | null> {
  const path = signalNotePath(root, meeting);
  const text = await readMaybe(vault, path);
  if (text === null || isBlankNote(text)) return null; // blank = missing: a re-run or the backfill writes it again
  try {
    return parseSignalNote(path, text);
  } catch {
    return null;
  }
}

export interface SignalScan {
  notes: ParsedSignalNote[];
  warnings: string[];
}

/** Every signal note in the folder (unparseable ones are reported, not thrown). */
export async function readSignalNotes(vault: VaultAdapter, root: string): Promise<SignalScan> {
  const notes: ParsedSignalNote[] = [];
  const warnings: string[] = [];
  for (const path of await listMd(vault, intelligencePaths(root).signalsDir)) {
    const text = await readMaybe(vault, path);
    if (text === null) continue;
    if (isBlankNote(text)) {
      warnings.push(`리뷰 신호 노트가 비어 있어 건너뜀 (${path}): 리뷰 신호 채우기로 그 회의를 다시 분석하면 채워집니다.`);
      continue;
    }
    try {
      const n = parseSignalNote(path, text);
      if (n) {
        notes.push(n);
        warnings.push(...n.warnings);
      }
    } catch (e) {
      warnings.push(`리뷰 신호 노트를 읽지 못해 건너뜀 (${path}): ${errText(e)}`);
    }
  }
  return { notes, warnings };
}

async function meetingExists(vault: VaultAdapter, root: string, meeting: string): Promise<boolean> {
  try {
    return await vault.exists(meetingNotePath(root, meeting));
  } catch {
    return false;
  }
}

/** Signal notes whose meeting note still exists (orphans of meetings deleted outside the plugin are ignored). */
export async function liveSignalNotes(vault: VaultAdapter, root: string): Promise<SignalScan> {
  const all = await readSignalNotes(vault, root);
  const notes: ParsedSignalNote[] = [];
  for (const n of all.notes) if (await meetingExists(vault, root, n.meeting)) notes.push(n);
  return { notes, warnings: all.warnings };
}

/** The parsed form of a signal note the stage has just written (no re-read needed). */
export function signalNoteAsParsed(root: string, data: SignalNoteData): ParsedSignalNote {
  const path = signalNotePath(root, data.meeting);
  return { ...data, path, name: path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/, ''), warnings: [] };
}

/** Writes the meeting's signal note; a note with broken markers is regenerated (its content is this run's output). */
export async function writeSignalNote(vault: VaultAdapter, root: string, data: SignalNoteData, warnings: string[] = []): Promise<string[]> {
  const path = signalNotePath(root, data.meeting);
  const existing = await readMaybe(vault, path);
  const written: string[] = [];
  await writeRebuildable(
    vault,
    path,
    existing,
    (cur) => {
      const text = cur !== null && parseFrontmatter(cur).data['type'] === NOTE_TYPE.signals ? updateSignalNoteText(cur, data, path) : renderSignalNote(data);
      return text === cur ? null : text;
    },
    written,
    warnings,
    REVIEW_BLOCK.signals,
  );
  return written;
}

/** Moves the signal note to the trash (or empties it when the adapter cannot trash). */
export async function dropSignalNote(
  vault: VaultAdapter,
  root: string,
  meeting: string,
  now: Date,
  warnings: string[] = [],
): Promise<{ trashed: string[]; written: string[] }> {
  const path = signalNotePath(root, meeting);
  const existing = await readMaybe(vault, path);
  if (existing === null) return { trashed: [], written: [] };
  if (vault.trash) {
    await vault.trash(path);
    return { trashed: [path], written: [] };
  }
  let parsed: ParsedSignalNote | null;
  try {
    parsed = parseSignalNote(path, existing);
  } catch (e) {
    warnings.push(`리뷰 신호 노트를 비우지 못했습니다 (${path}): ${errText(e)}`);
    return { trashed: [], written: [] };
  }
  if (!parsed || parsed.signals.length === 0) return { trashed: [], written: [] };
  const written: string[] = [];
  const data: SignalNoteData = { ...parsed, signals: [], criteria: [], updated: localDateTime(now) };
  await writeRebuildable(vault, path, existing, (cur) => (cur === null ? renderSignalNote(data) : updateSignalNoteText(cur, data, path)), written, warnings, REVIEW_BLOCK.signals);
  return { trashed: [], written };
}

// ---------------------------------------------------------------- aggregates

function asAggregate(n: ParsedSignalNote): AggregateNote {
  return { ...n, name: n.name };
}

/**
 * Rebuilds the criteria note and every reviewer note from the live signal notes. Writes only what changed.
 * `scan` = live signal notes the caller already has (the stage reuses its own scan instead of reading them twice).
 */
export async function rebuildAggregates(
  vault: VaultAdapter,
  root: string,
  now: Date,
  scan?: SignalScan,
): Promise<{ written: string[]; warnings: string[]; criteria: CriterionStat[] }> {
  const p = intelligencePaths(root);
  const { notes, warnings: scanWarnings } = scan ?? (await liveSignalNotes(vault, root));
  const warnings = [...scanWarnings];
  const agg = notes.map(asAggregate);
  const criteria = aggregateCriteria(agg);
  const reviewers = aggregateReviewers(agg);
  const updated = localDateTime(now);
  const written: string[] = [];

  const critExisting = await readMaybe(vault, p.criteria);
  if (critExisting !== null || criteria.length > 0) {
    await writeRebuildable(
      vault,
      p.criteria,
      critExisting,
      (cur) =>
        upsertGeneratedNote(cur, {
          block: REVIEW_BLOCK.criteria,
          content: renderCriteriaBlockContent(criteria),
          frontmatter: [
            ['type', NOTE_TYPE.criteria],
            ['criteria', criteria.length],
            ['signals', criteria.reduce((s, c) => s + c.signals, 0)],
            ['updated', updated],
          ],
          volatileKeys: ['updated'],
          title: '리뷰 평가 기준',
          intro: CRITERIA_INTRO,
          path: p.criteria,
        }),
      written,
      warnings,
      REVIEW_BLOCK.criteria,
    );
  }

  const current = new Set<string>();
  for (const r of reviewers) {
    const path = reviewerNotePath(root, r.name);
    current.add(path);
    const existing = await readMaybe(vault, path);
    await writeRebuildable(
      vault,
      path,
      existing,
      (cur) =>
        upsertGeneratedNote(cur, {
          block: REVIEW_BLOCK.reviewer,
          content: renderReviewerBlockContent(r),
          frontmatter: [
            ['type', NOTE_TYPE.reviewer],
            ['reviewer', r.name],
            ['signals', r.signals],
            ['updated', updated],
          ],
          volatileKeys: ['updated'],
          title: `리뷰어: ${r.name}`,
          intro: reviewerIntro(r.name),
          path,
        }),
      written,
      warnings,
      REVIEW_BLOCK.reviewer,
    );
  }
  // reviewers that no longer have signals keep their note (it may hold the user's own text) with an empty block
  for (const path of await listMd(vault, p.reviewersDir)) {
    if (current.has(path)) continue;
    const existing = await readMaybe(vault, path);
    if (existing === null) continue;
    const fm = parseFrontmatter(existing).data;
    if (fm['type'] !== NOTE_TYPE.reviewer) continue;
    const name = typeof fm['reviewer'] === 'string' ? fm['reviewer'] : '';
    await writeRebuildable(
      vault,
      path,
      existing,
      (cur) =>
        upsertGeneratedNote(cur, {
          block: REVIEW_BLOCK.reviewer,
          content: renderReviewerBlockContent(null),
          frontmatter: cur === null ? [['type', NOTE_TYPE.reviewer], ['reviewer', name], ['signals', 0], ['updated', updated]] : [['signals', 0], ['updated', updated]],
          volatileKeys: ['updated'],
          title: `리뷰어: ${name}`,
          intro: reviewerIntro(name),
          path,
        }),
      written,
      warnings,
      REVIEW_BLOCK.reviewer,
    );
  }
  return { written, warnings, criteria };
}

// ---------------------------------------------------------------- insights

export interface InsightRead {
  path: string;
  exists: boolean;
  entries: InsightEntry[];
  /** Set when the note's markers are broken (entries then empty). */
  error: string | null;
}

export async function readInsightEntries(vault: VaultAdapter, root: string, project: string): Promise<InsightRead> {
  const path = insightNotePath(root, project);
  const text = await readMaybe(vault, path);
  if (text === null || isBlankNote(text)) return { path, exists: false, entries: [], error: null };
  try {
    return { path, exists: true, entries: parseInsightEntries(text, path), error: null };
  } catch (e) {
    return { path, exists: true, entries: [], error: errText(e) };
  }
}

/**
 * Replaces the entry of `meeting` in the radar note of `project` (null = remove it). The note is created only when
 * there is something to put in it. A radar note with broken markers is left alone (warning): it is the user's
 * record of past insights and cannot be rebuilt without model calls.
 */
export async function setInsightEntry(
  vault: VaultAdapter,
  root: string,
  project: string,
  meeting: string,
  entry: InsightEntry | null,
  now: Date,
  warnings: string[] = [],
): Promise<string[]> {
  const path = insightNotePath(root, project);
  const read = await readMaybe(vault, path);
  const existing = isBlankNote(read) ? null : read; // a blank radar note is rebuilt from this entry
  if (existing === null && entry === null) return [];
  let text: string | null;
  try {
    const entries = existing === null ? [] : parseInsightEntries(existing, path);
    const kept = entries.filter((e) => e.source !== meeting);
    if (entry === null && kept.length === entries.length) return [];
    const next = entry === null ? kept : [...kept, entry];
    text = upsertGeneratedNote(existing, {
      block: REVIEW_BLOCK.insights,
      content: renderInsightBlockContent(next),
      frontmatter: insightFrontmatter(project, next.length, localDateTime(now)),
      volatileKeys: ['updated'],
      title: `리뷰 레이더: ${project}`,
      intro: INSIGHT_INTRO,
      path,
    });
  } catch (e) {
    if (!(e instanceof NoteParseError)) throw e;
    warnings.push(`리뷰 레이더 노트의 관리 블록이 깨져 건드리지 않았습니다 (${path}): ${e.message}`);
    return [];
  }
  const written: string[] = [];
  if (text !== null) await writeFile(vault, path, text, written, REVIEW_BLOCK.insights);
  return written;
}

/** Projects that have a radar note (from the notes' frontmatter). */
export async function listInsightProjects(vault: VaultAdapter, root: string): Promise<string[]> {
  const out: string[] = [];
  for (const path of await listMd(vault, intelligencePaths(root).insightsDir)) {
    const text = await readMaybe(vault, path);
    if (text === null) continue;
    const fm = parseFrontmatter(text).data;
    if (fm['type'] !== NOTE_TYPE.insights || typeof fm['project'] !== 'string') continue;
    out.push(unwikilink(fm['project']));
  }
  return out;
}

/** Removes the entries of `meeting` from every radar note (or only from `onlyProjects`). */
export async function removeInsightEntriesFor(
  vault: VaultAdapter,
  root: string,
  meeting: string,
  now: Date,
  onlyProjects?: string[],
  warnings: string[] = [],
): Promise<string[]> {
  const written: string[] = [];
  for (const project of await listInsightProjects(vault, root)) {
    if (onlyProjects && !onlyProjects.some((p) => sameProject(p, project))) continue;
    for (const w of await setInsightEntry(vault, root, project, meeting, null, now, warnings)) if (!written.includes(w)) written.push(w);
  }
  return written;
}

// ---------------------------------------------------------------- pre-reviews

/** Every pre-review note, newest first. */
export async function listPreReviews(vault: VaultAdapter, root: string): Promise<ParsedPreReview[]> {
  const out: ParsedPreReview[] = [];
  for (const path of await listMd(vault, intelligencePaths(root).preReviewsDir)) {
    const text = await readMaybe(vault, path);
    if (text === null) continue;
    try {
      const p = parsePreReviewNote(path, text);
      if (p) out.push(p);
    } catch {
      /* not a pre-review note */
    }
  }
  return out.sort((a, b) => (a.created < b.created ? 1 : a.created > b.created ? -1 : 0));
}

/**
 * Removes the comparison block of every pre-review that was compared with `meeting`, except pre-reviews of
 * `keepProject` (the meeting's current project: its comparison stays valid). Broken notes are skipped with a warning.
 */
export async function clearOutcomesOf(
  vault: VaultAdapter,
  root: string,
  meeting: string,
  keepProject: string | null = null,
  warnings: string[] = [],
): Promise<string[]> {
  const written: string[] = [];
  for (const p of await listPreReviews(vault, root)) {
    if (p.outcome?.meeting !== meeting) continue;
    if (keepProject !== null && sameProject(p.project, keepProject)) continue;
    const text = await readMaybe(vault, p.path);
    if (text === null) continue;
    let next: string;
    try {
      next = removeBlock(text, REVIEW_BLOCK.outcome, p.path);
    } catch (e) {
      warnings.push(`사전 리뷰 노트의 비교 결과를 지우지 못했습니다 (${p.path}): ${errText(e)}`);
      continue;
    }
    if (next !== text) await writeFile(vault, p.path, next, written, REVIEW_BLOCK.preReview);
  }
  return written;
}

// ---------------------------------------------------------------- lifecycle hooks

export interface ReviewCleanupResult {
  trashed: string[];
  written: string[];
  warnings: string[];
}

/** A meeting was deleted: its signal note and radar entries go, aggregates are rebuilt. */
export function removeMeetingReview(vault: VaultAdapter, rootFolder: string, meeting: string, now: Date): Promise<ReviewCleanupResult> {
  return serialReviewOp(async () => {
    const root = normalizeRoot(rootFolder);
    const warnings: string[] = [];
    const dropped = await dropSignalNote(vault, root, meeting, now, warnings);
    const written = [...dropped.written];
    for (const w of await removeInsightEntriesFor(vault, root, meeting, now, undefined, warnings)) if (!written.includes(w)) written.push(w);
    for (const w of await clearOutcomesOf(vault, root, meeting, null, warnings)) if (!written.includes(w)) written.push(w);
    if (dropped.trashed.length === 0 && written.length === 0) return { trashed: [], written: [], warnings };
    const agg = await rebuildAggregates(vault, root, now);
    for (const w of agg.written) if (!written.includes(w)) written.push(w);
    return { trashed: dropped.trashed, written, warnings: [...warnings, ...agg.warnings] };
  });
}

/**
 * A meeting moved to another project: the signal note follows; when it now belongs to one of the user's own projects,
 * its entries in that project's radar are removed (a project's own reviews are not "another project"). Entries for other
 * projects stay valid. A comparison of this meeting held by a pre-review of another project is removed, so that
 * pre-review waits for its own project's next review. Insights that would newly apply are not generated here (no model
 * call); reprocess or the backfill does. `legacyMyProjects` is used only when the vault has no "my projects" note.
 */
export function syncMeetingReviewProject(
  vault: VaultAdapter,
  rootFolder: string,
  meeting: string,
  project: string,
  legacyMyProjects: string[],
  now: Date,
): Promise<ReviewCleanupResult> {
  return serialReviewOp(async () => {
    const root = normalizeRoot(rootFolder);
    const warnings: string[] = [];
    const note = await readSignalNote(vault, root, meeting);
    if (!note) return { trashed: [], written: [], warnings };
    const written: string[] = [];
    const moved = !sameProject(note.project, project);
    if (moved) {
      for (const w of await writeSignalNote(vault, root, { ...note, project, updated: localDateTime(now) }, warnings)) written.push(w);
    }
    for (const w of await clearOutcomesOf(vault, root, meeting, project, warnings)) if (!written.includes(w)) written.push(w);
    const mine = (await effectiveMyProjects(vault, root, legacyMyProjects)).filter((p) => sameProject(p, project));
    if (mine.length > 0) {
      for (const w of await removeInsightEntriesFor(vault, root, meeting, now, mine, warnings)) if (!written.includes(w)) written.push(w);
    }
    if (!moved) return { trashed: [], written, warnings };
    const agg = await rebuildAggregates(vault, root, now);
    for (const w of agg.written) if (!written.includes(w)) written.push(w);
    return { trashed: [], written, warnings: [...warnings, ...agg.warnings] };
  });
}

/** Speakers of a meeting were renamed: signal speakers (and quotes) follow, reviewer notes are rebuilt. */
export function renameSpeakersInReview(
  vault: VaultAdapter,
  rootFolder: string,
  meeting: string,
  map: Record<string, string>,
  now: Date,
): Promise<ReviewCleanupResult> {
  return serialReviewOp(async () => {
    const root = normalizeRoot(rootFolder);
    const note = await readSignalNote(vault, root, meeting);
    if (!note) return { trashed: [], written: [], warnings: [] };
    let changed = false;
    const signals = note.signals.map((s) => {
      if (s.speaker === null || !Object.prototype.hasOwnProperty.call(map, s.speaker)) return s;
      changed = true;
      return { ...s, speaker: map[s.speaker] };
    });
    if (!changed) return { trashed: [], written: [], warnings: [] };
    const warnings: string[] = [];
    const written = await writeSignalNote(vault, root, { ...note, signals, updated: localDateTime(now) }, warnings);
    const agg = await rebuildAggregates(vault, root, now);
    for (const w of agg.written) if (!written.includes(w)) written.push(w);
    return { trashed: [], written, warnings: [...warnings, ...agg.warnings] };
  });
}

/** One utterance of a speaker change: its start, and its speaker before and after. */
export interface SpeakerChangeRow {
  startSec: number;
  before: string | null;
  after: string | null;
}

/**
 * The new speaker of a signal after a per-utterance speaker change (partial reassign, range reassign, Clova import,
 * their undo), or `undefined` when it stays. A signal with a timestamp follows the utterance of its speaker that was
 * running at that second (the latest one of that speaker starting at or before it); without a usable timestamp it
 * follows only when every utterance of its label went to the same speaker (a whole rename). Pure.
 */
export function signalSpeakerAfter(
  s: Pick<ReviewSignal, 'speaker' | 'timestamp'>,
  rows: readonly SpeakerChangeRow[],
): string | null | undefined {
  if (s.speaker === null) return undefined;
  const own: SpeakerChangeRow[] = rows.filter((r) => r.before === s.speaker);
  if (own.length === 0) return undefined;
  if (s.timestamp !== null) {
    let hit: SpeakerChangeRow | null = null;
    // timestamps in the prompt are whole seconds of the utterance start
    for (const r of own) if (Math.floor(r.startSec) <= s.timestamp && (hit === null || r.startSec >= hit.startSec)) hit = r;
    if (hit !== null) return hit.after === hit.before ? undefined : hit.after;
  }
  const to = own[0].after;
  if (own.some((r) => r.after !== to)) return undefined;
  return to === s.speaker ? undefined : to;
}

/**
 * The speakers of some utterances of a meeting changed (not a plain label map): signal speakers follow the utterance
 * they were said in (see `signalSpeakerAfter`), reviewer notes are rebuilt. No model call. Nothing is written when no
 * signal changes (or the meeting has no signal note).
 */
export function syncSignalSpeakers(
  vault: VaultAdapter,
  rootFolder: string,
  meeting: string,
  rows: readonly SpeakerChangeRow[],
  now: Date,
): Promise<ReviewCleanupResult> {
  return serialReviewOp(async () => {
    const root = normalizeRoot(rootFolder);
    const note = await readSignalNote(vault, root, meeting);
    if (!note) return { trashed: [], written: [], warnings: [] };
    let changed = false;
    const signals = note.signals.map((s) => {
      const to = signalSpeakerAfter(s, rows);
      if (to === undefined) return s;
      changed = true;
      return { ...s, speaker: to };
    });
    if (!changed) return { trashed: [], written: [], warnings: [] };
    const warnings: string[] = [];
    const written = await writeSignalNote(vault, root, { ...note, signals, updated: localDateTime(now) }, warnings);
    const agg = await rebuildAggregates(vault, root, now);
    for (const w of agg.written) if (!written.includes(w)) written.push(w);
    return { trashed: [], written, warnings: [...warnings, ...agg.warnings] };
  });
}

/** The meeting's kind changed: the signal note's `meeting_kind` follows (no other change, no rebuild). */
export function syncMeetingReviewKind(
  vault: VaultAdapter,
  rootFolder: string,
  meeting: string,
  kind: string | null,
): Promise<ReviewCleanupResult> {
  return serialReviewOp(async () => {
    const root = normalizeRoot(rootFolder);
    const note = await readSignalNote(vault, root, meeting);
    const want = kind !== null && kind.trim() !== '' ? kind.replace(/\s+/g, ' ').trim() : null;
    if (!note || (note.meetingKind ?? null) === want) return { trashed: [], written: [], warnings: [] };
    const warnings: string[] = [];
    // `updated` stays: the signals themselves did not change
    const written = await writeSignalNote(vault, root, { ...note, meetingKind: want }, warnings);
    return { trashed: [], written, warnings };
  });
}
