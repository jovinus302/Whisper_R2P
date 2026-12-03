import type { ActionItem, ContextUpdate, ContextUpdateReport, MeetingLink, MeetingSummary, NotesConfig, IsoDate } from '../vault';
import {
  BLOCK,
  compactDate,
  daysBetween,
  escapePayload,
  findBlock,
  findBlocks,
  localDate,
  localDateTime,
  metaLine,
  normalizeForCompare,
  normalizeText,
  actionIdPrefix,
  parseActionList,
  parseEntries,
  parseFrontmatter,
  patchFrontmatter,
  textSimilarity,
  renderActionLine,
  renderActionList,
  renderEntry,
  replaceBlock,
  unwikilink,
  wikilink,
} from '../vault';
import type { ActionListLine, MissingBlockPlacement } from '../vault';
import type { ContextProposal } from '../llm/contextUpdate';
import {
  PROJECT_HEADINGS,
  oneLine,
  parseDecisionLine,
  parseMeetingLinkLine,
  parseStateBlock,
  type StateBlockContent,
  renderDecisionLine,
  renderMeetingLinkLine,
} from './projectNote';
import { isLaterMeeting, latestMeetingName } from './meetingOrder';

/** A decision of the same meeting at least this similar to an existing one counts as the same decision (reprocess). */
const SAME_MEETING_SIMILARITY = 0.6;

export const ACTION_OPTS = { withTimestamps: false, withProvenance: true } as const;
const HISTORY_OPTS = { withTimestamps: false, withProvenance: false } as const;

function placement(ownHeading: string): MissingBlockPlacement {
  return { kind: 'before-heading', heading: PROJECT_HEADINGS.glossary, ownHeading };
}

export const displayTime = (d: Date): string => localDateTime(d).slice(0, 16).replace('T', ' ');

function emptyReport(): ContextUpdateReport {
  return {
    stateChanged: false,
    decisionsAdded: 0,
    decisionsSkippedDuplicate: 0,
    actionsAdded: [],
    actionsSkippedExisting: [],
    actionsResolved: [],
    actionsUpdated: [],
    actionsPruned: [],
    unknownActionIds: [],
    actionsWithdrawn: [],
    actionsHeldBack: [],
  };
}

/** `- [ ] task — owner 📅 due ^id` -> `task — owner 📅 due` (no checkbox, no id). */
export function plainActionText(item: ActionItem): string {
  return renderActionLine(item, HISTORY_OPTS)
    .replace(/^- \[[ xX]\] /, '')
    .replace(/ \^[A-Za-z0-9-]+$/, '');
}

function sourceLabel(update: ContextUpdate): string {
  return update.source.kind === 'meeting' ? update.source.meetingNote : `advice:${update.source.adviceId}`;
}

/** Removes the oldest entries (last in the block) beyond `max` by dropping their raw spans. */
function capEntries(content: string, max: number): string {
  const entries = parseEntries(content, 0).entries;
  if (entries.length <= max) return content;
  let out = content;
  for (let i = entries.length - 1; i >= max; i--) {
    const at = out.lastIndexOf(entries[i].raw);
    if (at >= 0) out = out.slice(0, at) + out.slice(at + entries[i].raw.length);
  }
  return out.replace(/\n+$/, '');
}

function meetingLinked(meetingsContent: string, name: string): boolean {
  for (const l of meetingsContent.split('\n')) {
    const m = parseMeetingLinkLine(l.replace(/\r$/, ''));
    if (m && m.name === name) return true;
  }
  return false;
}

/**
 * Name of the latest meeting the project note already records: the newest of `last_meeting` and the linked
 * meetings (the link list also covers a `last_meeting` that was not maintained). Null when none.
 */
function latestLinkedMeetingOf(text: string, meetingsContent: string): string | null {
  const cur = parseFrontmatter(text).data['last_meeting'];
  const names: string[] = [];
  if (typeof cur === 'string' && cur !== '' && cur !== 'null') names.push(unwikilink(cur));
  for (const l of meetingsContent.split(/\r?\n/)) {
    const m = parseMeetingLinkLine(l);
    if (m) names.push(m.name);
  }
  return latestMeetingName(names);
}

const lineKey = (s: string | null): string => normalizeForCompare((s ?? '').split(' — ').join(' - '));

/** True while a project line still equals what the earlier run derived (nobody edited task, owner or due). */
function sameDerivedLine(line: ActionItem, derived: ActionItem): boolean {
  return lineKey(line.task) === lineKey(derived.task) && lineKey(line.owner) === lineKey(derived.owner) && line.due === derived.due;
}

/** Pushes `cur` (the state about to be replaced) onto the newest end of the state history, capped at `stateHistoryMax`. */
export function pushStateHistory(
  out: string,
  cur: StateBlockContent,
  header: string,
  cfg: Pick<NotesConfig, 'stateHistoryMax'>,
  now: Date,
  path: string,
): string {
  const histContent = findBlock(out, BLOCK.stateHistory, path)?.content ?? '';
  const prefix = `s-${compactDate(localDate(now))}-`;
  const existing = parseEntries(histContent, 0).entries.filter((e) => e.meta.id.startsWith(prefix)).length;
  const entry = renderEntry({ id: `${prefix}${existing + 1}`, replacedAt: localDateTime(now), source: cur.source }, header, [], cur.text);
  const merged = histContent.trim() === '' ? entry : `${entry}\n\n${histContent}`;
  return replaceBlock(out, BLOCK.stateHistory, capEntries(merged, cfg.stateHistoryMax), placement(PROJECT_HEADINGS.stateHistory), path);
}

/** Open items first (file order), then done items by done date (ties keep file order); non-item lines keep their slots. */
export function orderActionLines(kept: ActionListLine[]): ActionListLine[] {
  const all = kept.flatMap((l) => (l.kind === 'item' ? [l.item] : []));
  const sorted = [
    ...all.filter((i) => !i.done),
    ...all
      .map((i, idx) => ({ i, idx }))
      .filter((x) => x.i.done)
      .sort((a, b) => (a.i.doneDate ?? '').localeCompare(b.i.doneDate ?? '') || a.idx - b.idx)
      .map((x) => x.i),
  ];
  let k = 0;
  const ordered: ActionListLine[] = [];
  for (const l of kept) ordered.push(l.kind === 'item' ? { kind: 'item', item: sorted[k++] } : l);
  while (k < sorted.length) ordered.push({ kind: 'item', item: sorted[k++] });
  return ordered;
}

export function applyContextUpdateToText(
  text: string,
  update: ContextUpdate,
  cfg: Pick<NotesConfig, 'stateHistoryMax' | 'resolvedRetentionDays'>,
  now: Date,
  path = '',
): { text: string; changed: boolean; report: ContextUpdateReport } {
  // Refuse to touch a malformed file (throws NoteParseError).
  findBlocks(text, path);

  const report = emptyReport();
  let out = text;
  const note = update.source.meetingNote;
  const content = (name: string): string => findBlock(out, name, path)?.content ?? '';

  // ---- 1. state (history is pushed before the state is replaced)
  if (update.newState !== null) {
    const next = normalizeText(update.newState).trim();
    const cur = parseStateBlock(content(BLOCK.state));
    if (next !== '' && next !== normalizeText(cur.text).trim()) {
      if (cur.text.trim() !== '') out = pushStateHistory(out, cur, `> [!quote]- 이전 상태 · ${displayTime(now)}`, cfg, now, path);
      const stateContent = `${metaLine({ v: 1, source: sourceLabel(update), at: localDateTime(now) })}\n${escapePayload(next)}`;
      out = replaceBlock(out, BLOCK.state, stateContent, placement(PROJECT_HEADINGS.state), path);
      report.stateChanged = true;
    }
  }

  // ---- 2. decisions (append-only, de-duplicated)
  if (update.addDecisions.length > 0) {
    const existingContent = content(BLOCK.decisions);
    const seen = new Set<string>();
    const fromThisMeeting: string[] = [];
    const fuzzy = update.replacesEarlierRun === true && update.source.kind === 'meeting';
    for (const line of existingContent.split(/\r?\n/)) {
      const d = parseDecisionLine(line);
      if (!d) continue;
      seen.add(normalizeForCompare(d.text));
      if (fuzzy && d.sourceNote === note) fromThisMeeting.push(d.text);
    }
    const added: string[] = [];
    for (const d of update.addDecisions) {
      const t = oneLine(d.text);
      const key = normalizeForCompare(t);
      if (t === '' || key === '') continue;
      if (seen.has(key) || (fuzzy && fromThisMeeting.some((e) => textSimilarity(e, t) >= SAME_MEETING_SIMILARITY))) {
        report.decisionsSkippedDuplicate += 1;
        continue;
      }
      seen.add(key);
      added.push(renderDecisionLine({ date: update.date, text: t, sourceNote: note, analysisId: d.analysisId }));
      report.decisionsAdded += 1;
    }
    if (added.length > 0) {
      const joined = added.join('\n');
      const next = existingContent.trim() === '' ? joined : `${existingContent}\n${joined}`;
      out = replaceBlock(out, BLOCK.decisions, next, placement(PROJECT_HEADINGS.decisions), path);
    }
  }

  // ---- 3. actions
  const actionsContent = content(BLOCK.actions);
  const lines: ActionListLine[] = parseActionList(actionsContent);
  const items = (): ActionItem[] => lines.flatMap((l) => (l.kind === 'item' ? [l.item] : []));
  const byId = (id: string): ActionItem | undefined => items().find((i) => i.id === id);
  let actionsDirty = false;
  const appended: ActionItem[] = [];

  const rerun = update.replacesEarlierRun === true && update.source.kind === 'meeting';
  // Only a project note that already links this meeting has seen the earlier run's actions.
  const alreadyLinked = rerun && meetingLinked(content(BLOCK.meetings), note);
  const previousIds = new Set(update.previousActionIds ?? []);
  const latestLinked = rerun ? latestLinkedMeetingOf(text, content(BLOCK.meetings)) : null;
  const laterMeetingKnown = alreadyLinked && latestLinked !== null && isLaterMeeting(latestLinked, note);

  for (const a of update.addActions) {
    if (byId(a.id) || appended.some((x) => x.id === a.id)) {
      report.actionsSkippedExisting.push(a.id);
      continue;
    }
    if (alreadyLinked && previousIds.has(a.id)) {
      // pruned or deleted by hand since the earlier run
      report.actionsSkippedExisting.push(a.id);
      continue;
    }
    if (laterMeetingKnown) {
      report.actionsHeldBack.push(a.id);
      continue;
    }
    appended.push({
      ...a,
      done: false,
      doneDate: null,
      resolvedIn: null,
      timestamps: [],
      sourceNote: note,
      history: [],
    });
    report.actionsAdded.push(a.id);
    actionsDirty = true;
  }
  for (const a of appended) lines.push({ kind: 'item', item: a });

  // A re-derived run of the same meeting withdraws its earlier actions that are no longer derived, unless they
  // were completed or touched (history) on the project side.
  if (rerun) {
    const derived = new Set(update.addActions.map((a) => a.id));
    const candidates = new Map((update.withdrawCandidates ?? []).map((c) => [c.id, c]));
    const idPrefix = `${actionIdPrefix(note)}-`;
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = lines[i];
      if (l.kind !== 'item') continue;
      const it = l.item;
      const cand = candidates.get(it.id);
      if (
        cand !== undefined &&
        it.id.startsWith(idPrefix) &&
        !it.done &&
        it.history.length === 0 &&
        !derived.has(it.id) &&
        sameDerivedLine(it, cand)
      ) {
        lines.splice(i, 1);
        report.actionsWithdrawn.unshift(it.id);
        actionsDirty = true;
      }
    }
  }

  for (const r of update.resolveActions) {
    const t = byId(r.id);
    if (!t || t.done) {
      report.unknownActionIds.push(r.id);
      continue;
    }
    t.done = true;
    t.doneDate = update.date;
    t.resolvedIn = note;
    t.history = [...t.history, `${update.date} 완료 처리: ${oneLine(r.evidence)} (${wikilink(note)})`];
    report.actionsResolved.push(r.id);
    actionsDirty = true;
  }

  for (const u of update.updateActions) {
    const t = byId(u.id);
    if (!t || t.done) {
      report.unknownActionIds.push(u.id);
      continue;
    }
    t.history = [...t.history, `${update.date} 변경 전: ${plainActionText(t)} (${wikilink(note)})`];
    if (u.task !== null) t.task = oneLine(u.task);
    if (u.owner !== null) t.owner = u.owner;
    if (u.ownerInferred !== null) t.ownerInferred = u.ownerInferred;
    if (u.due !== null) t.due = u.due;
    report.actionsUpdated.push(u.id);
    actionsDirty = true;
  }

  // prune resolved items past retention
  const today = localDate(now);
  const kept: ActionListLine[] = [];
  for (const l of lines) {
    if (
      l.kind === 'item' &&
      l.item.done &&
      l.item.doneDate !== null &&
      daysBetween(l.item.doneDate, today) > cfg.resolvedRetentionDays
    ) {
      report.actionsPruned.push(l.item.id);
      actionsDirty = true;
      continue;
    }
    kept.push(l);
  }

  if (actionsDirty) {
    out = replaceBlock(out, BLOCK.actions, renderActionList(orderActionLines(kept), ACTION_OPTS), placement(PROJECT_HEADINGS.actions), path);
  }

  // ---- 4. meetings
  if (update.linkMeeting) {
    const link: MeetingLink = update.linkMeeting;
    const meetingsContent = content(BLOCK.meetings);
    const links: MeetingLink[] = [];
    const rawLines: string[] = [];
    for (const l of meetingsContent.split(/\r?\n/)) {
      if (l.trim() === '') continue;
      const m = parseMeetingLinkLine(l);
      if (m) links.push(m);
      else rawLines.push(l);
    }
    if (!links.some((m) => m.name === link.name)) {
      links.push(link);
      links.sort((a, b) => b.date.localeCompare(a.date) || b.name.localeCompare(a.name));
      const next = [...links.map(renderMeetingLinkLine), ...rawLines].join('\n');
      out = replaceBlock(out, BLOCK.meetings, next, placement(PROJECT_HEADINGS.meetings), path);
    }
  }

  // ---- 5. frontmatter
  if (out !== text) {
    const updates: Array<[string, string]> = [['updated', localDate(now)]];
    if (update.source.kind === 'meeting') {
      const fm = parseFrontmatter(out);
      const cur = fm.data['last_meeting'];
      const curName = typeof cur === 'string' && cur !== '' && cur !== 'null' ? unwikilink(cur) : null;
      // a name without a date prefix cannot be compared: this meeting then takes over, as before
      if (curName === null || !isLaterMeeting(curName, note)) updates.push(['last_meeting', wikilink(note)]);
    }
    out = patchFrontmatter(out, updates);
  }

  return { text: out, changed: out !== text, report };
}

export function buildMeetingContextUpdate(args: {
  project: string;
  meetingNote: string;
  meetingDate: IsoDate;
  summary: MeetingSummary;
  proposal: ContextProposal | null;
  replacesEarlierRun?: boolean;
  withdrawCandidates?: ActionItem[];
  previousActionIds?: string[];
}): ContextUpdate {
  const { project, meetingNote, meetingDate, summary, proposal, replacesEarlierRun, withdrawCandidates, previousActionIds } = args;
  return {
    project,
    source: { kind: 'meeting', meetingNote, meetingDate },
    date: meetingDate,
    newState: proposal ? proposal.newState : null,
    addDecisions: summary.decisions.map((d) => ({ text: d.text, analysisId: null })),
    addActions: summary.actionItems,
    resolveActions: proposal ? proposal.resolveActions : [],
    updateActions: proposal ? proposal.updateActions : [],
    linkMeeting: { date: meetingDate, name: meetingNote },
    ...(replacesEarlierRun ? { replacesEarlierRun: true } : {}),
    ...(replacesEarlierRun && withdrawCandidates ? { withdrawCandidates } : {}),
    ...(replacesEarlierRun && previousActionIds ? { previousActionIds } : {}),
  };
}
