/**
 * What one meeting left in a project note (actions, decisions, the meeting link, maybe the project state), and the
 * pure text transforms that move those traces to another project or remove them (project move / meeting delete).
 * Every function takes text and returns text; every one refuses a malformed note (NoteParseError).
 */
import type { ActionItem, DecisionLogEntry, NotesConfig } from '../vault';
import {
  BLOCK,
  escapePayload,
  findBlock,
  findBlocks,
  localDate,
  localDateTime,
  metaLine,
  normalizeForCompare,
  parseActionList,
  parseEntries,
  parseFrontmatter,
  patchFrontmatter,
  renderActionList,
  replaceBlock,
  unwikilink,
  wikilink,
} from '../vault';
import type { ActionListLine, MissingBlockPlacement } from '../vault';
import { latestMeetingName } from './meetingOrder';
import {
  PROJECT_HEADINGS,
  oneLine,
  parseDecisionLine,
  parseMeetingLinkLine,
  parseStateBlock,
  renderDecisionLine,
} from './projectNote';
import { ACTION_OPTS, displayTime, orderActionLines, pushStateHistory } from './update';

export type TraceReason = 'move' | 'delete';

export interface MeetingTraces {
  /** Actions whose sourceNote is this meeting, with full project-side state (id, done, doneDate, resolvedIn, history). */
  actions: ActionItem[];
  /** Decision lines whose source is this meeting (incl. lines added from an approved analysis). */
  decisions: DecisionLogEntry[];
  /** The project's meetings block links this meeting. */
  linked: boolean;
}

export interface RemoveTracesReport {
  actionsRemoved: string[];
  decisionsRemoved: number;
  /** Actions of OTHER meetings that this meeting had marked done; reopened. */
  actionsReopened: string[];
  /** Actions of other meetings whose text this meeting changed (history line links it); left unchanged. */
  actionsTouchedLeft: string[];
  unlinked: boolean;
  state: 'restored' | 'cleared' | 'may-include' | 'untouched';
}

function placement(ownHeading: string): MissingBlockPlacement {
  return { kind: 'before-heading', heading: PROJECT_HEADINGS.glossary, ownHeading };
}

const same = (a: string | null, b: string): boolean => a !== null && unwikilink(a) === b;

function actionLines(text: string, path: string): ActionListLine[] {
  return parseActionList(findBlock(text, BLOCK.actions, path)?.content ?? '');
}

function nonEmpty(content: string): string[] {
  return content.split(/\r?\n/).filter((l) => l.trim() !== '');
}

/** Reads what `note` left in the project note text. */
export function collectMeetingTraces(text: string, note: string, path = ''): MeetingTraces {
  findBlocks(text, path);
  const actions: ActionItem[] = [];
  for (const l of actionLines(text, path)) if (l.kind === 'item' && same(l.item.sourceNote, note)) actions.push(l.item);
  const decisions: DecisionLogEntry[] = [];
  for (const line of nonEmpty(findBlock(text, BLOCK.decisions, path)?.content ?? '')) {
    const d = parseDecisionLine(line);
    if (d && d.sourceNote === note) decisions.push(d);
  }
  const linked = nonEmpty(findBlock(text, BLOCK.meetings, path)?.content ?? '').some((l) => parseMeetingLinkLine(l)?.name === note);
  return { actions, decisions, linked };
}

/**
 * Removes the traces of `note` from a project note: its actions and decisions, its meeting link, the completions it
 * caused (reopened), and its project state when it still is the current one (restored from the state history).
 * Known limitation: a state written by an approved analysis of this meeting (`source: advice:<id>`) is not recognised.
 */
export function removeMeetingTracesFromText(
  text: string,
  note: string,
  reason: TraceReason,
  cfg: Pick<NotesConfig, 'stateHistoryMax'>,
  now: Date,
  path = '',
): { text: string; changed: boolean; report: RemoveTracesReport } {
  findBlocks(text, path);
  const report: RemoveTracesReport = {
    actionsRemoved: [],
    decisionsRemoved: 0,
    actionsReopened: [],
    actionsTouchedLeft: [],
    unlinked: false,
    state: 'untouched',
  };
  const today = localDate(now);
  let out = text;

  // ---- actions
  const lines = actionLines(out, path);
  const kept: ActionListLine[] = [];
  let actionsDirty = false;
  for (const l of lines) {
    if (l.kind === 'item' && same(l.item.sourceNote, note)) {
      report.actionsRemoved.push(l.item.id);
      actionsDirty = true;
      continue;
    }
    kept.push(l);
  }
  for (const l of kept) {
    if (l.kind !== 'item') continue;
    const it = l.item;
    if (it.done && same(it.resolvedIn, note)) {
      it.done = false;
      it.doneDate = null;
      it.resolvedIn = null;
      it.history = [
        ...it.history,
        reason === 'move'
          ? `${today} 완료 취소: 근거 회의 ${wikilink(note)}가 다른 프로젝트로 옮겨짐`
          : `${today} 완료 취소: 근거 회의 ‘${note}’가 삭제됨`,
      ];
      report.actionsReopened.push(it.id);
      actionsDirty = true;
    } else if (it.history.some((h) => h.includes(wikilink(note)))) {
      report.actionsTouchedLeft.push(it.id);
    }
  }
  if (actionsDirty) {
    out = replaceBlock(out, BLOCK.actions, renderActionList(orderActionLines(kept), ACTION_OPTS), placement(PROJECT_HEADINGS.actions), path);
  }

  // ---- decisions
  const decContent = findBlock(out, BLOCK.decisions, path)?.content ?? '';
  if (decContent !== '') {
    const keep: string[] = [];
    let removed = 0;
    for (const line of decContent.split('\n')) {
      if (parseDecisionLine(line)?.sourceNote === note) removed++;
      else keep.push(line);
    }
    if (removed > 0) {
      report.decisionsRemoved = removed;
      out = replaceBlock(out, BLOCK.decisions, keep.join('\n').replace(/\n+$/, ''), placement(PROJECT_HEADINGS.decisions), path);
    }
  }

  // ---- meeting link
  const meetContent = findBlock(out, BLOCK.meetings, path)?.content ?? '';
  const remainingLinks: string[] = [];
  {
    const keep: string[] = [];
    for (const line of meetContent.split('\n')) {
      const m = parseMeetingLinkLine(line);
      if (m && m.name === note) report.unlinked = true;
      else {
        keep.push(line);
        if (m) remainingLinks.push(m.name);
      }
    }
    if (report.unlinked) {
      out = replaceBlock(out, BLOCK.meetings, keep.join('\n').replace(/\n+$/, ''), placement(PROJECT_HEADINGS.meetings), path);
    }
  }

  // ---- state
  const cur = parseStateBlock(findBlock(out, BLOCK.state, path)?.content ?? '');
  const histContent = findBlock(out, BLOCK.stateHistory, path)?.content ?? '';
  const history = parseEntries(histContent, 0).entries;
  if (cur.source === note) {
    const label = reason === 'move' ? '이 회의 이동' : '이 회의 삭제';
    const header = `> [!quote]- 되돌린 상태 (${label}) · ${displayTime(now)}`;
    // the first entry that is neither a "reverted" copy nor derived from this very meeting
    const prevIdx = history.findIndex((e) => !isRevertedEntry(e) && e.meta['source'] !== note);
    const prev = prevIdx >= 0 ? history[prevIdx] : undefined;
    if (prev !== undefined) {
      const rest = histContent.replace(prev.raw, '').replace(/^\n+/, '').replace(/\n{3,}/g, '\n\n').replace(/\n+$/, '');
      out = replaceBlock(out, BLOCK.stateHistory, rest, placement(PROJECT_HEADINGS.stateHistory), path);
      if (cur.text.trim() !== '') out = pushStateHistory(out, cur, header, cfg, now, path);
      const prevSource = typeof prev.meta['source'] === 'string' ? (prev.meta['source'] as string) : null;
      const stateContent = `${metaLine({ v: 1, source: prevSource ?? 'restored', at: localDateTime(now) })}\n${escapePayload(prev.body)}`;
      out = replaceBlock(out, BLOCK.state, stateContent, placement(PROJECT_HEADINGS.state), path);
      report.state = 'restored';
    } else {
      if (cur.text.trim() !== '') out = pushStateHistory(out, cur, header, cfg, now, path);
      out = replaceBlock(out, BLOCK.state, '', placement(PROJECT_HEADINGS.state), path);
      report.state = 'cleared';
    }
  } else if (history.some((e) => e.meta['source'] === note && !isRevertedEntry(e))) {
    report.state = 'may-include';
  }

  // ---- frontmatter
  if (report.unlinked || out !== text) {
    const fmUpdates: Array<[string, string | null]> = [['updated', today]];
    const last = parseFrontmatter(out).data['last_meeting'];
    if (typeof last === 'string' && last !== '' && last !== 'null' && unwikilink(last) === note) {
      const latest = latestMeetingName(remainingLinks);
      fmUpdates.push(['last_meeting', latest === null ? null : wikilink(latest)]);
    }
    out = patchFrontmatter(out, fmUpdates);
  }
  return { text: out, changed: out !== text, report };
}

function isRevertedEntry(e: { raw: string }): boolean {
  return e.raw.includes('[!quote]- 되돌린 상태');
}

/**
 * Adds the collected traces to another project note: actions whose id is missing (kept as they are), decisions that
 * are not there yet. The meeting link, the state and `last_meeting` are left to `runContextStage`.
 */
export function transplantMeetingTracesToText(
  text: string,
  traces: MeetingTraces,
  path = '',
): { text: string; changed: boolean; actionsAdded: string[]; decisionsAdded: number } {
  findBlocks(text, path);
  let out = text;
  const actionsAdded: string[] = [];
  let decisionsAdded = 0;

  const lines = actionLines(out, path);
  const have = new Set(lines.flatMap((l) => (l.kind === 'item' ? [l.item.id] : [])));
  for (const a of traces.actions) {
    if (have.has(a.id)) continue;
    have.add(a.id);
    lines.push({ kind: 'item', item: { ...a, history: [...a.history] } });
    actionsAdded.push(a.id);
  }
  if (actionsAdded.length > 0) {
    out = replaceBlock(out, BLOCK.actions, renderActionList(orderActionLines(lines), ACTION_OPTS), placement(PROJECT_HEADINGS.actions), path);
  }

  const decContent = findBlock(out, BLOCK.decisions, path)?.content ?? '';
  const seen = new Set<string>();
  for (const line of decContent.split(/\r?\n/)) {
    const d = parseDecisionLine(line);
    if (d) seen.add(`${normalizeForCompare(d.text)}|${d.sourceNote}`);
  }
  const added: string[] = [];
  for (const d of traces.decisions) {
    const key = `${normalizeForCompare(d.text)}|${d.sourceNote}`;
    if (seen.has(key)) continue;
    seen.add(key);
    added.push(renderDecisionLine({ ...d, text: oneLine(d.text) }));
    decisionsAdded++;
  }
  if (added.length > 0) {
    const joined = added.join('\n');
    out = replaceBlock(out, BLOCK.decisions, decContent.trim() === '' ? joined : `${decContent.replace(/\n+$/, '')}\n${joined}`, placement(PROJECT_HEADINGS.decisions), path);
  }

  return { text: out, changed: out !== text, actionsAdded, decisionsAdded };
}

/** Korean notice lines for the removal report of one project (lines whose count is 0 are skipped). */
export function describeTraceRemoval(project: string, r: RemoveTracesReport, reason: TraceReason): string[] {
  const out: string[] = [];
  const p = `‘${project}’`;
  if (r.actionsRemoved.length > 0 || r.decisionsRemoved > 0) {
    out.push(`${p}에서 이 회의의 할 일 ${r.actionsRemoved.length}건과 결정 ${r.decisionsRemoved}건을 뺐습니다.`);
  } else if (r.unlinked) {
    out.push(`${p}에서 이 회의 연결을 뺐습니다.`);
  }
  if (r.actionsReopened.length > 0) {
    out.push(`이 회의를 근거로 완료 처리했던 ${p}의 할 일 ${r.actionsReopened.length}건을 다시 열었습니다.`);
  }
  if (r.actionsTouchedLeft.length > 0) {
    out.push(`이 회의 때문에 내용이 바뀐 ${p}의 할 일 ${r.actionsTouchedLeft.length}건은 그대로 두었습니다. 프로젝트 화면에서 확인해 주세요.`);
  }
  if (r.state === 'restored') {
    out.push(`${p}의 프로젝트 상태를 이 회의 이전 상태로 되돌렸습니다. 되돌린 내용은 상태 이력에 남아 있습니다.`);
  } else if (r.state === 'cleared') {
    out.push(`${p}의 프로젝트 상태는 이 회의로만 만들어져 있어 비웠습니다. 내용은 상태 이력에 남아 있습니다.`);
  } else if (r.state === 'may-include') {
    out.push(`${p}의 현재 프로젝트 상태에는 이 회의 내용이 섞여 있을 수 있습니다. 이후 회의가 상태를 이미 바꿔서 자동으로 되돌리지 않았습니다. 프로젝트 화면에서 확인해 주세요.`);
  }
  void reason;
  return out;
}
