/**
 * Corrects a word in an EXISTING meeting (transcript, summary, this meeting's project lines, title) and optionally
 * remembers it in the glossary. The same places as a speaker rename; one undo record per call.
 */
import { rewriteTermsInCanonical, rewriteTermsInMeetingNotes, rewriteTermsInProject } from '../context/termRewrite';
import { applyRulesToTranscript } from '../glossary/apply';
import { compileRules, replaceTerms } from '../glossary/match';
import { validateGlossaryTerm, validateGlossaryVariant, type GlossaryCategory } from '../glossary/model';
import type { TermRule } from '../glossary/rule';
import {
  InvalidInputError,
  NotesError,
  listMeetings,
  normalizeRoot,
  projectNotePath,
  readMeetingDoc,
  recordTermFixes,
  setMeetingTitle,
  UNSORTED_PROJECT,
} from '../vault';
import { serialMeetingOp } from './assignProject';
import { notesConfig, type AppDeps } from './deps';
import { saveGlossaryEntry } from './glossary';
import { loadMeeting } from './meeting';
import { writeTranscriptNote } from './transcriptWrite';
import { recordingVault, type UndoRecord } from './undo';

export interface TermFixPreview {
  transcript: number;
  summary: number;
  project: number;
  /** The corrected title when the title changes, else null. */
  title: string | null;
  total: number;
  perRule: { wrong: string; right: string; count: number }[];
}

function titleOf(title: string, c: ReturnType<typeof compileRules>): string | null {
  const r = replaceTerms(title, c, 'plain');
  return r.count > 0 && r.text.trim() !== '' && r.text !== title ? r.text : null;
}

type Compiled = ReturnType<typeof compileRules>;

/** Each rule compiled alone: how many places it changes in the transcript, the meeting note, the project lines and the title. */
function countPerRule(
  c: Compiled,
  doc: Awaited<ReturnType<typeof loadMeeting>>['doc'],
  transcript: Awaited<ReturnType<typeof loadMeeting>>['transcript'],
  meetingText: string | null,
  project: { path: string; text: string } | null,
): { wrong: string; right: string; count: number }[] {
  return c.rules.map((r) => {
    const one = compileRules([r]);
    let count = transcript ? applyRulesToTranscript(transcript, one).count : 0;
    if (meetingText !== null) count += rewriteTermsInCanonical(meetingText, doc.path, one).count;
    if (project) count += rewriteTermsInProject(project.text, project.path, doc.name, one).count;
    if (titleOf(doc.frontmatter.title, one) !== null) count += 1;
    return { wrong: r.wrong, right: r.right, count };
  });
}

async function readProjectNote(deps: AppDeps, doc: Awaited<ReturnType<typeof loadMeeting>>['doc']): Promise<{ path: string; text: string } | null> {
  const proj = doc.frontmatter.project;
  if (!proj || proj === UNSORTED_PROJECT) return null;
  const path = projectNotePath(normalizeRoot(notesConfig(deps.settings).rootFolder), proj);
  const text = await deps.vault.read(path);
  return text === null ? null : { path, text };
}

/** Pure reads: how many places a fix would change. */
export async function previewTermFix(deps: AppDeps, meetingPath: string, rules: TermRule[]): Promise<TermFixPreview> {
  const c = compileRules(rules);
  const cfg = notesConfig(deps.settings);
  const { doc, transcript } = await loadMeeting(deps, meetingPath);
  const transcriptCount = transcript ? applyRulesToTranscript(transcript, c).count : 0;
  const notes = await rewriteTermsInMeetingNotes(deps.vault, cfg, meetingPath, c, deps.now(), { dryRun: true });
  const title = titleOf(doc.frontmatter.title, c);

  const perRule = countPerRule(c, doc, transcript, await deps.vault.read(meetingPath), await readProjectNote(deps, doc));
  return {
    transcript: transcriptCount,
    summary: notes.summary,
    project: notes.project,
    title,
    total: transcriptCount + notes.summary + notes.project + (title !== null ? 1 : 0),
    perRule,
  };
}

export interface TermFixResult extends TermFixPreview {
  written: string[];
  warnings: string[];
  glossary: { moved: { variant: string; from: string }[] } | null;
  undo: UndoRecord | null;
}

/**
 * Applies the rules to one meeting. Runs inside `serialMeetingOp` (one global, non-re-entrant queue): nothing in here
 * may call another `serialMeetingOp` user (rename / move / assign), so the title goes through `setMeetingTitle`.
 */
export function fixTermsInMeeting(
  deps: AppDeps,
  meetingPath: string,
  rules: TermRule[],
  o: { remember?: { category: GlossaryCategory | null } | null; record?: boolean } = {},
): Promise<TermFixResult> {
  return serialMeetingOp(async () => {
    const c = compileRules(rules);
    const rec = o.record === false ? null : recordingVault(deps.vault);
    const d: AppDeps = rec ? { ...deps, vault: rec.vault } : deps;
    const cfg = notesConfig(deps.settings);
    const written: string[] = [];
    const warnings: string[] = [];
    const add = (ps: string[]): void => {
      for (const p of ps) if (!written.includes(p)) written.push(p);
    };

    // 1. glossary (validated as a whole first, so an invalid rule writes nothing at all)
    let glossary: TermFixResult['glossary'] = null;
    if (o.remember) {
      for (const r of c.rules) {
        const msg = validateGlossaryTerm(r.right) ?? validateGlossaryVariant(r.wrong, r.right);
        if (msg) throw new InvalidInputError(msg);
      }
      const moved: { variant: string; from: string }[] = [];
      for (const r of c.rules) {
        const g = await saveGlossaryEntry(d, { term: r.right, category: o.remember.category, variants: [r.wrong] }, 'merge');
        add(g.written);
        moved.push(...g.moved);
      }
      glossary = { moved };
    }

    const { doc, transcript } = await loadMeeting(d, meetingPath);
    const perRule = countPerRule(c, doc, transcript, await d.vault.read(meetingPath), await readProjectNote(d, doc));

    // 2. transcript
    let transcriptCount = 0;
    if (transcript && doc.transcriptPath) {
      const r = applyRulesToTranscript(transcript, c);
      if (r.count > 0) {
        await writeTranscriptNote(d, doc, r.transcript);
        add([doc.transcriptPath]);
        transcriptCount = r.count;
      }
    }

    // 3. summary and this meeting's project lines (+ pack, index)
    let summary = 0;
    let project = 0;
    try {
      const n = await rewriteTermsInMeetingNotes(d.vault, cfg, meetingPath, c, deps.now());
      summary = n.summary;
      project = n.project;
      add(n.written);
      warnings.push(...n.warnings);
    } catch (e) {
      if (!(e instanceof NotesError)) throw e;
      warnings.push(`요약/프로젝트 노트를 고치지 못했습니다: ${e.message}`);
    }

    // 4. title (title_auto stays: the user did not type it)
    let title: string | null = null;
    const newTitle = titleOf(doc.frontmatter.title, c);
    if (newTitle !== null) {
      try {
        const t = await setMeetingTitle(d.vault, meetingPath, newTitle, { keepAuto: true });
        add(t.written);
        warnings.push(...t.warnings);
        title = t.title;
      } catch (e) {
        if (!(e instanceof NotesError)) throw e;
        warnings.push(`제목을 고치지 못했습니다: ${e.message}`);
      }
    }

    // 5. audit trail
    const total = transcriptCount + summary + project + (title !== null ? 1 : 0);
    if (total > 0) {
      const recorded = c.rules.filter((_, i) => perRule[i].count > 0);
      try {
        add((await recordTermFixes(d.vault, meetingPath, recorded.length > 0 ? recorded : [...c.rules])).written);
      } catch (e) {
        if (!(e instanceof NotesError)) throw e;
        warnings.push(`용어 교정 기록을 남기지 못했습니다: ${e.message}`);
      }
    }

    const undo = rec ? rec.take('용어 고치기', deps.now().getTime()) : null;
    return { transcript: transcriptCount, summary, project, title, total, perRule, written, warnings, glossary, undo };
  });
}

export interface BackfillItem {
  path: string;
  title: string;
  date: string;
  reviewed: boolean;
  preview: TermFixPreview | null;
  skip: string | null;
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

/** Scans every meeting, newest first. Meetings with nothing to fix are left out; unusable ones are listed with a reason. */
export async function previewGlossaryBackfill(
  deps: AppDeps,
  rules: TermRule[],
  onProgress?: (i: number, n: number) => void,
  signal?: { cancelled: boolean },
): Promise<BackfillItem[]> {
  const root = normalizeRoot(notesConfig(deps.settings).rootFolder);
  const refs = await listMeetings(deps.vault, root, deps.now());
  const out: BackfillItem[] = [];
  for (let i = 0; i < refs.length; i++) {
    if (i % 5 === 0) {
      await tick();
      if (signal?.cancelled) return out;
    }
    onProgress?.(i + 1, refs.length);
    const ref = refs[i];
    try {
      const doc = await readMeetingDoc(deps.vault, ref.path);
      const base = { path: ref.path, title: doc.frontmatter.title, date: ref.date as string, reviewed: doc.frontmatter.status === 'reviewed' };
      if (doc.frontmatter.movingFrom !== null) {
        out.push({ ...base, preview: null, skip: '프로젝트 이동이 끝나지 않은 회의입니다' });
        continue;
      }
      const preview = await previewTermFix(deps, ref.path, rules);
      if (preview.total > 0) out.push({ ...base, preview, skip: null });
    } catch {
      out.push({ path: ref.path, title: ref.name, date: ref.date as string, reviewed: false, preview: null, skip: '회의 노트를 읽지 못했습니다' });
    }
  }
  return out;
}

/** Applies the rules to the chosen meetings one after another, with ONE undo record for the whole batch. */
export async function applyGlossaryBackfill(
  deps: AppDeps,
  paths: string[],
  rules: TermRule[],
  onProgress?: (i: number, n: number) => void,
): Promise<{ done: string[]; failed: { path: string; reason: string }[]; undo: UndoRecord | null }> {
  const rec = recordingVault(deps.vault);
  const batch: AppDeps = { ...deps, vault: rec.vault };
  const done: string[] = [];
  const failed: { path: string; reason: string }[] = [];
  for (let i = 0; i < paths.length; i++) {
    onProgress?.(i + 1, paths.length);
    try {
      await fixTermsInMeeting(batch, paths[i], rules, { record: false });
      done.push(paths[i]);
    } catch (e) {
      failed.push({ path: paths[i], reason: e instanceof Error ? e.message : String(e) });
    }
  }
  return { done, failed, undo: rec.take(`용어집 적용 (회의 ${done.length}개)`, deps.now().getTime()) };
}
