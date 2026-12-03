/**
 * Follows an edit of a meeting's structured summary (decisions, action items) into the project note: only the lines
 * produced by THIS meeting are touched, other meetings' lines (even identical ones) never.
 */
import type { SummaryEditDelta } from '../app/summaryEdits';
import type { NotesConfig } from '../vault';
import type { VaultAdapter } from '../types';
import {
  BLOCK,
  UNSORTED_PROJECT,
  normalizeForCompare,
  normalizeRoot,
  parseActionList,
  projectNotePath,
  readMeetingDoc,
  renderActionList,
  wikilink,
  type ActionItem,
} from '../vault';
import { writeIndex } from './indexNote';
import { writeContextPack } from './pack';
import { oneLine, parseDecisionLine, renderDecisionLine } from './projectNote';
import { mapBlock, writeChecked } from './speakerRename';
import { ACTION_OPTS, orderActionLines, plainActionText } from './update';

function syncDecisions(content: string, meetingName: string, meetingDate: string, d: SummaryEditDelta): string {
  const lines = content.split('\n');
  const mine = (l: string): { date: string; text: string; analysisId: string | null } | null => {
    const p = parseDecisionLine(l);
    return p && p.sourceNote === meetingName ? { date: p.date, text: p.text, analysisId: p.analysisId } : null;
  };
  const findLine = (text: string): number => {
    const key = normalizeForCompare(text);
    return lines.findIndex((l) => {
      const m = mine(l);
      return m !== null && normalizeForCompare(m.text) === key;
    });
  };

  for (const e of d.decisionsEdited) {
    const i = findLine(e.before);
    const m = i >= 0 ? mine(lines[i]) : null;
    if (i < 0 || m === null) continue;
    const cr = lines[i].endsWith('\r') ? '\r' : '';
    lines[i] = renderDecisionLine({ date: m.date, text: oneLine(e.after), sourceNote: meetingName, analysisId: m.analysisId }) + cr;
  }
  for (const text of d.decisionsRemoved) {
    const i = findLine(text);
    if (i >= 0) lines.splice(i, 1);
  }
  const added: string[] = [];
  for (const text of d.decisionsAdded) {
    const t = oneLine(text);
    if (t === '' || findLine(t) >= 0) continue;
    added.push(renderDecisionLine({ date: meetingDate, text: t, sourceNote: meetingName, analysisId: null }));
  }
  let out = lines.join('\n');
  if (added.length > 0) out = out.trim() === '' ? added.join('\n') : `${out}\n${added.join('\n')}`;
  return out;
}

function syncActions(content: string, meetingName: string, d: SummaryEditDelta, today: string, warnings: string[]): string {
  const lines = parseActionList(content);
  const items = (): ActionItem[] => lines.flatMap((l) => (l.kind === 'item' ? [l.item] : []));
  const mineById = (id: string): ActionItem | undefined => items().find((i) => i.id === id && i.sourceNote === meetingName);
  let dirty = false;

  for (const e of d.actionsEdited) {
    const t = mineById(e.before.id);
    if (!t || t.done) continue; // never propagated, or already resolved
    t.history = [...t.history, `${today} 변경 전: ${plainActionText(t)} (${wikilink(meetingName)})`];
    if (e.after.task !== e.before.task) t.task = oneLine(e.after.task);
    if (e.after.owner !== e.before.owner) {
      t.owner = e.after.owner;
      t.ownerInferred = false;
    }
    if (e.after.due !== e.before.due) t.due = e.after.due;
    dirty = true;
  }
  for (const r of d.actionsRemoved) {
    const t = mineById(r.id);
    if (!t) continue;
    if (t.done || t.history.length > 0) {
      warnings.push(`프로젝트 노트의 할 일 ‘${oneLine(t.task)}’은 이미 처리·변경된 기록이 있어 그대로 두었습니다.`);
      continue;
    }
    const at = lines.findIndex((l) => l.kind === 'item' && l.item === t);
    if (at >= 0) {
      lines.splice(at, 1);
      dirty = true;
    }
  }
  for (const a of d.actionsAdded) {
    if (items().some((i) => i.id === a.id)) continue;
    lines.push({
      kind: 'item',
      item: { ...a, done: false, doneDate: null, resolvedIn: null, timestamps: [], sourceNote: meetingName, history: [] },
    });
    dirty = true;
  }
  return dirty ? renderActionList(orderActionLines(lines), ACTION_OPTS) : content;
}

export function syncSummaryEditToProjectText(
  text: string,
  path: string,
  meetingName: string,
  meetingDate: string,
  d: SummaryEditDelta,
  today: string,
): { text: string; changed: boolean; warnings: string[] } {
  const warnings: string[] = [];
  let next = text;
  next = mapBlock(next, BLOCK.decisions, path, (c) => syncDecisions(c, meetingName, meetingDate, d));
  next = mapBlock(next, BLOCK.actions, path, (c) => syncActions(c, meetingName, d, today, warnings));
  return { text: next, changed: next !== text, warnings };
}

export async function syncSummaryEditToProject(
  vault: VaultAdapter,
  cfg: NotesConfig,
  meetingPath: string,
  d: SummaryEditDelta,
  now: Date,
): Promise<{ written: string[]; warnings: string[] }> {
  const written: string[] = [];
  const doc = await readMeetingDoc(vault, meetingPath);
  const project = doc.frontmatter.project;
  if (project === null || project.trim() === '' || project === UNSORTED_PROJECT) return { written, warnings: [] };
  const notePath = projectNotePath(normalizeRoot(cfg.rootFolder), project);
  const note = await vault.read(notePath);
  if (note === null) return { written, warnings: [] };
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const r = syncSummaryEditToProjectText(note, notePath, doc.name, doc.frontmatter.date, d, today);
  if (r.changed) {
    await writeChecked(vault, notePath, r.text);
    written.push(notePath);
  }
  // The context pack embeds this meeting's canonical summary, which the caller just changed.
  for (const p of (await writeContextPack(vault, cfg, project, now)).written) written.push(p);
  if (r.changed) for (const p of (await writeIndex(vault, cfg, now)).written) written.push(p);
  return { written, warnings: r.warnings };
}
