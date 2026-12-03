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
  CANONICAL_HEADINGS,
  type MeetingSummary,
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

const SKIP_SECTIONS = new Set<string>([CANONICAL_HEADINGS.clarifications, CANONICAL_HEADINGS.corrections]);

function sameShape(a: MeetingSummary, b: MeetingSummary): boolean {
  return (
    a.decisions.length === b.decisions.length &&
    a.actionItems.length === b.actionItems.length &&
    a.topics.length === b.topics.length &&
    a.clarifications.length === b.clarifications.length &&
    a.corrections.length === b.corrections.length &&
    a.summary.length === b.summary.length
  );
}

export function rewriteTermsInCanonical(
  text: string,
  path: string,
  c: CompiledRules,
): { text: string; count: number; perRule: number[]; warning: string | null } {
  const perRule = c.rules.map(() => 0);
  const none = { text, count: 0, perRule, warning: null };
  const block = findBlock(text, BLOCK.canonical, path);
  if (!block) return none;
  let count = 0;
  const tally: number[] = c.rules.map(() => 0);
  const next = mapBlock(text, BLOCK.canonical, path, (content) => {
    // lines 0-2 are the meta line, the callout header and a blank line; the body starts at line 3
    const lines = content.split('\n');
    let section: string | null = null;
    let changed = false;
    for (let i = 3; i < lines.length; i++) {
      const raw = lines[i];
      const cr = raw.endsWith('\r') ? '\r' : '';
      const line = cr ? raw.slice(0, -1) : raw;
      const h = /^## (.*?)\s*$/.exec(line);
      if (h) section = h[1];
      if (/^#{1,2} /.test(line)) continue;
      if (section !== null && SKIP_SECTIONS.has(section)) continue;
      const r = replaceTerms(line, c, 'markdown');
      if (r.count === 0) continue;
      count += r.count;
      r.perRule.forEach((n, k) => (tally[k] += n));
      lines[i] = r.text + cr;
      changed = true;
    }
    return changed ? lines.join('\n') : content;
  });
  if (next === text) return none;
  const newBlock = findBlock(next, BLOCK.canonical, path);
  const before = parseCanonicalBlockContent(block.content);
  const after = newBlock ? parseCanonicalBlockContent(newBlock.content) : null;
  if (before?.summary != null && (after === null || after.summary === null || !sameShape(before.summary, after.summary))) {
    return { text, count: 0, perRule, warning: CANONICAL_WARNING };
  }
  return { text: next, count, perRule: tally, warning: null };
}

export function rewriteTermsInProject(
  text: string,
  path: string,
  meetingName: string,
  c: CompiledRules,
): { text: string; count: number; perRule: number[] } {
  let count = 0;
  const perRule = c.rules.map(() => 0);
  const fn = (s: string): string => {
    const r = replaceTerms(s, c, 'markdown');
    count += r.count;
    r.perRule.forEach((n, k) => (perRule[k] += n));
    return r.text;
  };
  let next = text;
  next = mapBlock(next, BLOCK.state, path, (x) => mapStateBlock(x, meetingName, fn));
  next = mapBlock(next, BLOCK.stateHistory, path, (x) => mapStateHistoryBlock(x, meetingName, fn));
  next = mapBlock(next, BLOCK.actions, path, (x) => mapActionHeads(x, meetingName, fn));
  next = mapBlock(next, BLOCK.decisions, path, (x) => mapDecisionsBlock(x, meetingName, fn));
  return next === text ? { text, count: 0, perRule: c.rules.map(() => 0) } : { text: next, count, perRule };
}

export async function rewriteTermsInMeetingNotes(
  vault: VaultAdapter,
  cfg: NotesConfig,
  meetingPath: string,
  c: CompiledRules,
  now: Date,
  o: { dryRun?: boolean } = {},
): Promise<{ summary: number; project: number; perRule: number[]; written: string[]; warnings: string[] }> {
  const written: string[] = [];
  const perRule = c.rules.map(() => 0);
  const addRule = (a: number[]): void => a.forEach((n, k) => (perRule[k] += n));
  const warnings: string[] = [];
  let summary = 0;
  let project = 0;
  if (c.rules.length === 0) return { summary, project, perRule, written, warnings };

  const root = normalizeRoot(cfg.rootFolder);
  const doc = await readMeetingDoc(vault, meetingPath);
  const text = await vault.read(meetingPath);
  let meetingChanged = false;
  if (text !== null) {
    const r = rewriteTermsInCanonical(text, meetingPath, c);
    if (r.warning) warnings.push(r.warning);
    if (r.text !== text) {
      summary = r.count;
      addRule(r.perRule);
      if (!o.dryRun) {
        await writeChecked(vault, meetingPath, r.text);
        written.push(meetingPath);
      }
      meetingChanged = true;
    }
  }

  const projectName = doc.frontmatter.project;
  if (projectName === null || projectName.trim() === '' || projectName === UNSORTED_PROJECT) return { summary, project, perRule, written, warnings };
  const notePath = projectNotePath(root, projectName);
  const note = await vault.read(notePath);
  if (note === null) return { summary, project, perRule, written, warnings };
  const pr = rewriteTermsInProject(note, notePath, doc.name, c);
  const projectChanged = pr.text !== note;
  if (projectChanged) {
    project = pr.count;
    addRule(pr.perRule);
    if (!o.dryRun) {
      await writeChecked(vault, notePath, pr.text);
      written.push(notePath);
    }
  }
  if (!o.dryRun && (projectChanged || meetingChanged)) {
    for (const p of (await writeContextPack(vault, cfg, projectName, now)).written) written.push(p);
    if (projectChanged) for (const p of (await writeIndex(vault, cfg, now)).written) written.push(p);
  }
  return { summary, project, perRule, written, warnings };
}
