/**
 * Applies glossary correction rules to the notes derived from ONE meeting: its canonical summary and the lines this
 * meeting produced in its project note (state, state history, actions, decisions), then refreshes pack and index.
 * Same scope and safety rules as the speaker rename (`speakerRename.ts`): text outside managed blocks and other
 * meetings' lines are never touched, wikilinks, block ids, markers, code and URLs are protected by the matcher.
 */
import { replaceTerms, type CompiledRules } from '../glossary/match';
import type { VaultAdapter } from '../types';
import {
  BLOCK,
  UNSORTED_PROJECT,
  findBlock,
  normalizeRoot,
  parseCanonicalBlockContent,
  projectNotePath,
  readMeetingDoc,
  type NotesConfig,
} from '../vault';
import { writeIndex } from './indexNote';
import { writeContextPack } from './pack';
import { mapActionHeads, mapBlock, mapDecisionsBlock, mapStateBlock, mapStateHistoryBlock, writeChecked } from './speakerRename';

const CANONICAL_WARNING = '요약의 형식이 깨질 수 있어 요약은 고치지 않았습니다.';

export function rewriteTermsInCanonical(
  text: string,
  path: string,
  c: CompiledRules,
): { text: string; count: number; warning: string | null } {
  const block = findBlock(text, BLOCK.canonical, path);
  if (!block) return { text, count: 0, warning: null };
  let count = 0;
  const next = mapBlock(text, BLOCK.canonical, path, (content) => {
    const nl = content.indexOf('\n');
    if (nl < 0) return content; // only the meta line: nothing to correct
    const r = replaceTerms(content.slice(nl + 1), c, 'markdown');
    count = r.count;
    return r.count === 0 ? content : content.slice(0, nl + 1) + r.text;
  });
  if (next === text) return { text, count: 0, warning: null };
  const newBlock = findBlock(next, BLOCK.canonical, path);
  const before = parseCanonicalBlockContent(block.content);
  const after = newBlock ? parseCanonicalBlockContent(newBlock.content) : null;
  if (before?.summary != null && (after === null || after.summary === null)) {
    return { text, count: 0, warning: CANONICAL_WARNING };
  }
  return { text: next, count, warning: null };
}

export function rewriteTermsInProject(
  text: string,
  path: string,
  meetingName: string,
  c: CompiledRules,
): { text: string; count: number } {
  let count = 0;
  const fn = (s: string): string => {
    const r = replaceTerms(s, c, 'markdown');
    count += r.count;
    return r.text;
  };
  let next = text;
  next = mapBlock(next, BLOCK.state, path, (x) => mapStateBlock(x, meetingName, fn));
  next = mapBlock(next, BLOCK.stateHistory, path, (x) => mapStateHistoryBlock(x, meetingName, fn));
  next = mapBlock(next, BLOCK.actions, path, (x) => mapActionHeads(x, meetingName, fn));
  next = mapBlock(next, BLOCK.decisions, path, (x) => mapDecisionsBlock(x, meetingName, fn));
  return next === text ? { text, count: 0 } : { text: next, count };
}

export async function rewriteTermsInMeetingNotes(
  vault: VaultAdapter,
  cfg: NotesConfig,
  meetingPath: string,
  c: CompiledRules,
  now: Date,
  o: { dryRun?: boolean } = {},
): Promise<{ summary: number; project: number; written: string[]; warnings: string[] }> {
  const written: string[] = [];
  const warnings: string[] = [];
  let summary = 0;
  let project = 0;
  if (c.rules.length === 0) return { summary, project, written, warnings };

  const root = normalizeRoot(cfg.rootFolder);
  const doc = await readMeetingDoc(vault, meetingPath);
  const text = await vault.read(meetingPath);
  let meetingChanged = false;
  if (text !== null) {
    const r = rewriteTermsInCanonical(text, meetingPath, c);
    if (r.warning) warnings.push(r.warning);
    if (r.text !== text) {
      summary = r.count;
      if (!o.dryRun) {
        await writeChecked(vault, meetingPath, r.text);
        written.push(meetingPath);
      }
      meetingChanged = true;
    }
  }

  const projectName = doc.frontmatter.project;
  if (projectName === null || projectName.trim() === '' || projectName === UNSORTED_PROJECT) return { summary, project, written, warnings };
  const notePath = projectNotePath(root, projectName);
  const note = await vault.read(notePath);
  if (note === null) return { summary, project, written, warnings };
  const pr = rewriteTermsInProject(note, notePath, doc.name, c);
  const projectChanged = pr.text !== note;
  if (projectChanged) {
    project = pr.count;
    if (!o.dryRun) {
      await writeChecked(vault, notePath, pr.text);
      written.push(notePath);
    }
  }
  if (!o.dryRun && (projectChanged || meetingChanged)) {
    for (const p of (await writeContextPack(vault, cfg, projectName, now)).written) written.push(p);
    if (projectChanged) for (const p of (await writeIndex(vault, cfg, now)).written) written.push(p);
  }
  return { summary, project, written, warnings };
}
