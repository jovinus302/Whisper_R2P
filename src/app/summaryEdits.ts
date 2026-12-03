/** Pure: structured edits of a MeetingSummary (assistant). The input object is never mutated. */
import type { AssistantAction } from '../assistant/actions';
import { actionIdPrefix, maxActionIndex, newAction, type ActionItem, type MeetingSummary } from '../vault';

export type SummaryEdit = Extract<
  AssistantAction,
  {
    type:
      | 'summary_set'
      | 'summary_edit'
      | 'summary_remove'
      | 'decision_add'
      | 'decision_edit'
      | 'decision_remove'
      | 'action_add'
      | 'action_edit'
      | 'action_remove';
  }
>;

export interface SummaryEditDelta {
  decisionsAdded: string[];
  decisionsEdited: { before: string; after: string }[];
  decisionsRemoved: string[];
  actionsAdded: ActionItem[];
  actionsEdited: { before: ActionItem; after: ActionItem }[];
  actionsRemoved: ActionItem[];
}

export const CHANGED_LIST_MESSAGE = '그 사이 할 일 목록이 바뀌었습니다.';
export const CHANGED_SUMMARY_MESSAGE = '그 사이 요약이 바뀌었습니다.';

export function emptyDelta(): SummaryEditDelta {
  return { decisionsAdded: [], decisionsEdited: [], decisionsRemoved: [], actionsAdded: [], actionsEdited: [], actionsRemoved: [] };
}

/**
 * Every index refers to the ORIGINAL arrays: edits first, then removes (by original index), then adds are appended.
 * The result therefore never depends on the order of the edits.
 */
export function applySummaryEdits(
  s: MeetingSummary,
  edits: SummaryEdit[],
  o: { meetingName: string; existingText: string },
): { summary: MeetingSummary; delta: SummaryEditDelta; applied: string[]; skipped: { id: string; reason: string }[] } {
  const applied: string[] = [];
  const skipped: { id: string; reason: string }[] = [];
  const delta = emptyDelta();

  const summary: string[] = [...s.summary];
  const decisions = s.decisions.map((d) => ({ ...d, timestamps: [...d.timestamps] }));
  const actions = s.actionItems.map((a) => ({ ...a, timestamps: [...a.timestamps], history: [...a.history] }));
  const dropSummary = new Set<number>();
  const dropDecision = new Set<number>();
  const dropAction = new Set<number>();
  const addedDecisions: SummaryEdit[] = [];
  const addedActions: SummaryEdit[] = [];
  let replacement: string[] | null = null;

  const skip = (id: string, reason: string): void => {
    skipped.push({ id, reason });
  };

  for (const e of edits) {
    switch (e.type) {
      case 'summary_set':
        replacement = [...e.lines];
        applied.push(e.id);
        break;
      case 'summary_edit':
        if (e.index < 0 || e.index >= s.summary.length) skip(e.id, CHANGED_SUMMARY_MESSAGE);
        else {
          summary[e.index] = e.text;
          applied.push(e.id);
        }
        break;
      case 'summary_remove':
        if (e.index < 0 || e.index >= s.summary.length) skip(e.id, CHANGED_SUMMARY_MESSAGE);
        else {
          dropSummary.add(e.index);
          applied.push(e.id);
        }
        break;
      case 'decision_edit':
        if (e.index < 0 || e.index >= s.decisions.length) skip(e.id, CHANGED_SUMMARY_MESSAGE);
        else {
          delta.decisionsEdited.push({ before: s.decisions[e.index].text, after: e.text });
          decisions[e.index].text = e.text;
          applied.push(e.id);
        }
        break;
      case 'decision_remove':
        if (e.index < 0 || e.index >= s.decisions.length) skip(e.id, CHANGED_SUMMARY_MESSAGE);
        else {
          delta.decisionsRemoved.push(s.decisions[e.index].text);
          dropDecision.add(e.index);
          applied.push(e.id);
        }
        break;
      case 'decision_add':
        addedDecisions.push(e);
        break;
      case 'action_edit': {
        const cur = s.actionItems[e.index];
        if (!cur || cur.id !== e.actionId) {
          skip(e.id, CHANGED_LIST_MESSAGE);
          break;
        }
        const next = actions[e.index];
        if (e.task !== null) next.task = e.task;
        if (e.owner !== null) {
          next.owner = e.owner.set;
          next.ownerInferred = false;
        }
        if (e.due !== null) next.due = e.due.set;
        delta.actionsEdited.push({ before: cur, after: { ...next } });
        applied.push(e.id);
        break;
      }
      case 'action_remove': {
        const cur = s.actionItems[e.index];
        if (!cur || cur.id !== e.actionId) {
          skip(e.id, CHANGED_LIST_MESSAGE);
          break;
        }
        delta.actionsRemoved.push(cur);
        dropAction.add(e.index);
        applied.push(e.id);
        break;
      }
      case 'action_add':
        addedActions.push(e);
        break;
    }
  }

  const prefix = actionIdPrefix(o.meetingName);
  let next = maxActionIndex(o.existingText, prefix);
  for (const a of s.actionItems) {
    const m = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-(\\d+)$`).exec(a.id);
    if (m) next = Math.max(next, Number(m[1]));
  }

  const outDecisions = decisions.filter((_, i) => !dropDecision.has(i));
  for (const e of addedDecisions) {
    if (e.type !== 'decision_add') continue;
    outDecisions.push({ text: e.text, decidedBy: null, timestamps: [] });
    delta.decisionsAdded.push(e.text);
    applied.push(e.id);
  }
  const outActions = actions.filter((_, i) => !dropAction.has(i));
  for (const e of addedActions) {
    if (e.type !== 'action_add') continue;
    next += 1;
    const item = newAction({ id: `${prefix}-${next}`, task: e.task, owner: e.owner, due: e.due });
    outActions.push(item);
    delta.actionsAdded.push(item);
    applied.push(e.id);
  }

  const outSummary = replacement ?? summary.filter((_, i) => !dropSummary.has(i));
  return { summary: { ...s, summary: outSummary, decisions: outDecisions, actionItems: outActions }, delta, applied, skipped };
}
