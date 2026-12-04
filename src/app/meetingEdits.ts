import { applyContextUpdate, readProjectContext, writeContextPack } from '../context';
import {
  BLOCK,
  NoteNotFoundError,
  UNSORTED_PROJECT,
  findBlock,
  localDate,
  normalizeRoot,
  parseActionLine,
  parseMeetingNote,
  setMeetingTitle,
  type ContextUpdate,
} from '../vault';
import { serialMeetingOp } from './assignProject';
import { errorMessage, notesConfig, type AppDeps } from './deps';
import { reRuleKindAfterTitle } from './meetingKind';

/**
 * Writes made by the R2P app view that have no ready-made app function yet (ticking one action item). Imported by
 * path, not through the `src/app` barrel. Deliberately narrow: one checkbox line in the canonical block plus calls to
 * the existing context writers.
 */
export interface ActionDoneResult {
  meetingUpdated: boolean;
  projectUpdated: boolean;
  written: string[];
  warnings: string[];
}

export const ACTION_NOT_FOUND = '이미 완료된 항목이거나 노트에서 찾지 못했습니다.';

/** Pure: the meeting note text with the action line in the canonical block ticked; null when not found or already done. */
export function markActionDoneInMeetingText(text: string, path: string, actionId: string, today: string): string | null {
  let span;
  try {
    span = findBlock(text, BLOCK.canonical, path);
  } catch {
    return null;
  }
  if (!span) return null;
  // Slice the raw text: `span.content` may differ from it (trailing newline), and the rebuild must be byte-exact.
  const lines = text.slice(span.contentStart, span.contentEnd).split('\n');
  const idx = lines.findIndex((l) => l.startsWith('- [') && parseActionLine(l)?.id === actionId);
  if (idx < 0) return null;
  const item = parseActionLine(lines[idx]);
  if (!item || item.done) return null;
  const tail = ` ^${actionId}`;
  const raw = lines[idx];
  const cr = raw.endsWith('\r') ? '\r' : '';
  const body = cr ? raw.slice(0, -1) : raw;
  if (!body.startsWith('- [ ] ') || !body.endsWith(tail)) return null;
  lines[idx] = `- [x] ${body.slice('- [ ] '.length, body.length - tail.length)} ✅ ${today}${tail}${cr}`;
  const next = text.slice(0, span.contentStart) + lines.join('\n') + text.slice(span.contentEnd);
  try {
    const before = parseMeetingNote(path, text).canonical?.summary?.actionItems ?? [];
    const after = parseMeetingNote(path, next).canonical?.summary?.actionItems ?? [];
    if (after.length !== before.length || after.find((a) => a.id === actionId)?.done !== true) return null;
  } catch {
    return null;
  }
  return next;
}

/** Marks one action done in the meeting note (canonical block) and resolves it in the project note. One-way: there is no reopen. */
export async function setActionDone(
  deps: AppDeps,
  target: { actionId: string; meetingPath: string | null; project: string | null },
): Promise<ActionDoneResult> {
  const { vault } = deps;
  const now = deps.now();
  const today = localDate(now);
  const cfg = notesConfig(deps.settings);
  const root = normalizeRoot(cfg.rootFolder);
  const out: ActionDoneResult = { meetingUpdated: false, projectUpdated: false, written: [], warnings: [] };

  let meetingName: string | null = null;
  let meetingDate: string | null = null;
  let project = target.project;
  if (target.meetingPath) {
    const text = await vault.read(target.meetingPath);
    if (text === null) throw new NoteNotFoundError(target.meetingPath);
    const next = markActionDoneInMeetingText(text, target.meetingPath, target.actionId, today);
    if (next !== null) {
      await vault.write(target.meetingPath, next);
      out.meetingUpdated = true;
      out.written.push(target.meetingPath);
    }
    try {
      const doc = parseMeetingNote(target.meetingPath, next ?? text);
      meetingName = doc.name;
      meetingDate = doc.frontmatter.date;
      project ??= doc.frontmatter.project;
    } catch (e) {
      out.warnings.push(`회의 노트를 읽지 못했습니다: ${errorMessage(e)}`);
    }
  }

  if (project && project !== UNSORTED_PROJECT) {
    try {
      const ctx = await readProjectContext(vault, root, project);
      const open = ctx?.actions.find((a) => a.id === target.actionId && !a.done) ?? null;
      const note = meetingName ?? open?.sourceNote ?? null;
      if (open && note) {
        const update: ContextUpdate = {
          project,
          source: { kind: 'meeting', meetingNote: note, meetingDate: meetingDate ?? today },
          date: today,
          newState: null,
          addDecisions: [],
          addActions: [],
          resolveActions: [{ id: target.actionId, evidence: '앱에서 완료로 표시' }],
          updateActions: [],
          linkMeeting: null,
        };
        const res = await applyContextUpdate(vault, cfg, update, now);
        if (res.changed) {
          out.projectUpdated = true;
          for (const w of res.written) if (!out.written.includes(w)) out.written.push(w);
          try {
            const pack = await writeContextPack(vault, cfg, project, now);
            for (const w of pack.written) if (!out.written.includes(w)) out.written.push(w);
          } catch (e) {
            out.warnings.push(`맥락 팩을 갱신하지 못했습니다: ${errorMessage(e)}`);
          }
        }
      }
    } catch (e) {
      out.warnings.push(`프로젝트 노트에 반영하지 못했습니다: ${errorMessage(e)}`);
    }
  }

  if (!out.meetingUpdated && !out.projectUpdated && out.warnings.length === 0) out.warnings.push(ACTION_NOT_FOUND);
  return out;
}

/** Rebuilds the context pack note (existing writer; idempotent) and returns its text for the clipboard. */
export async function contextPackText(
  deps: AppDeps,
  project: string,
): Promise<{ text: string; chars: number; path: string; written: string[] }> {
  const r = await writeContextPack(deps.vault, notesConfig(deps.settings), project, deps.now());
  const text = await deps.vault.read(r.path);
  if (text === null) throw new NoteNotFoundError(r.path);
  return { text, chars: text.length, path: r.path, written: r.written };
}

/** Changes the shown title of a meeting (frontmatter + H1); the file name stays. */
export function renameMeetingTitle(
  deps: AppDeps,
  meetingPath: string,
  title: string,
): Promise<{ written: string[]; title: string; warnings: string[] }> {
  return serialMeetingOp(async () => {
    const r = await setMeetingTitle(deps.vault, meetingPath, title);
    // an automatic kind may now match a title keyword (rules only; a manual kind is never touched)
    const k = await reRuleKindAfterTitle(deps, meetingPath);
    return k.written.length > 0 ? { ...r, written: [...new Set([...r.written, ...k.written])] } : r;
  });
}
