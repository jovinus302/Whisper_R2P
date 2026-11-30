/**
 * Maps the model's flat change JSON to the ProposedChange union (invalid entries are dropped with a reason,
 * never thrown) and turns approved changes into a ContextUpdate.
 */
import type { Transcript } from '../types';
import type {
  Advice,
  ChangeKind,
  ContextUpdate,
  DroppedChange,
  Evidence,
  ProjectContext,
  ProposedChange,
} from '../vault';
import {
  CHANGE_KIND_LABELS,
  cleanPersonName,
  firstTextLine,
  compactDate,
  guardDueAgainstTask,
  isIsoDate,
  localDate,
  newAction,
  normalizeForCompare,
  parseHms,
} from '../vault';

export interface AdviceChangeJson {
  kind: ChangeKind;
  rationale: string;
  evidence: { quote: string; timestamp: string | null }[];
  text: string | null;
  task: string | null;
  owner: string | null;
  owner_inferred: boolean | null;
  due: string | null;
  action_id: string | null;
  new_state: string | null;
}

const PREVIEW_CHARS = 40;

export function verifyQuote(quote: string, transcript: Transcript | null): boolean {
  if (!transcript) return false;
  const q = normalizeForCompare(quote);
  if (q === '') return false;
  const all = normalizeForCompare(transcript.utterances.map((u) => u.text).join(' '));
  return all.includes(q);
}

function preview(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  const chars = Array.from(oneLine);
  return chars.length > PREVIEW_CHARS ? chars.slice(0, PREVIEW_CHARS).join('') + '…' : oneLine;
}

export function labelForChange(c: Omit<ProposedChange, 'label'>): string {
  // Omit on a union keeps only the common keys, so read kind-specific fields loosely.
  const x = c as unknown as Record<string, unknown>;
  const str = (k: string): string => (typeof x[k] === 'string' ? (x[k] as string) : '');
  const base = CHANGE_KIND_LABELS[c.kind];
  let detail = '';
  switch (c.kind) {
    case 'add_decision':
      detail = preview(str('text'));
      break;
    case 'add_action': {
      const owner = str('owner');
      detail = preview(str('task')) + (owner !== '' ? ` — ${owner}` : '');
      break;
    }
    case 'resolve_action':
    case 'update_action':
      detail = preview(str('actionTask'));
      break;
    case 'update_state':
      detail = preview(firstTextLine(str('newState')));
      break;
    case 'promote_to_canonical':
      detail = str('analysisId');
      break;
    case 'keep_as_analysis':
      detail = '';
      break;
  }
  return detail === '' ? base : `${base}: ${detail}`;
}

function nonEmpty(s: string | null | undefined): string | null {
  if (typeof s !== 'string') return null;
  const t = s.replace(/\s+/g, ' ').trim();
  return t === '' ? null : t;
}

export function mapAdviceChanges(
  raw: AdviceChangeJson[],
  ctx: { revision: number; analysisId: string; project: ProjectContext | null; transcript: Transcript | null },
): { changes: ProposedChange[]; dropped: DroppedChange[]; warnings: string[] } {
  const changes: ProposedChange[] = [];
  const dropped: DroppedChange[] = [];
  const warnings: string[] = [];
  const openActions = new Map((ctx.project?.actions ?? []).filter((a) => !a.done).map((a) => [a.id, a]));
  let seenState = false;
  let seenPromote = false;
  let seenKeep = false;

  const drop = (r: AdviceChangeJson, reason: string): void => {
    dropped.push({ kind: String(r.kind), reason, raw: r });
  };

  for (const r of raw) {
    const contextKind =
      r.kind === 'add_decision' ||
      r.kind === 'add_action' ||
      r.kind === 'resolve_action' ||
      r.kind === 'update_action' ||
      r.kind === 'update_state';
    if (contextKind && !ctx.project) {
      drop(r, '미분류 회의라 프로젝트 맥락에 반영할 수 없음');
      continue;
    }
    const evidence: Evidence[] = (Array.isArray(r.evidence) ? r.evidence : [])
      .filter((e) => e && typeof e.quote === 'string')
      .map((e) => ({
        quote: e.quote,
        timestamp: e.timestamp ? parseHms(e.timestamp) : null,
        verified: verifyQuote(e.quote, ctx.transcript),
      }));
    const id = `r${ctx.revision}c${changes.length + 1}`;
    const base = { id, rationale: typeof r.rationale === 'string' ? r.rationale.trim() : '', evidence };
    let change: Omit<ProposedChange, 'label'> | null = null;

    switch (r.kind) {
      case 'add_decision': {
        const text = nonEmpty(r.text);
        if (!text) {
          drop(r, '결정 내용이 비어 있음');
          continue;
        }
        change = { ...base, kind: 'add_decision', text } as Omit<ProposedChange, 'label'>;
        break;
      }
      case 'add_action': {
        const task = nonEmpty(r.task);
        if (!task) {
          drop(r, '액션 내용이 비어 있음');
          continue;
        }
        const guarded = guardDueAgainstTask(task, r.due && isIsoDate(r.due) ? r.due : null);
        if (guarded.warning !== null) {
          warnings.push(guarded.warning);
          base.rationale = `${base.rationale} (${guarded.warning})`.trim();
        }
        change = {
          ...base,
          kind: 'add_action',
          task,
          owner: cleanPersonName(nonEmpty(r.owner)),
          ownerInferred: r.owner_inferred === true,
          due: guarded.due,
        } as Omit<ProposedChange, 'label'>;
        break;
      }
      case 'resolve_action': {
        const target = r.action_id ? openActions.get(r.action_id) : undefined;
        if (!target) {
          drop(r, '열린 액션 목록에 없는 action_id');
          continue;
        }
        change = { ...base, kind: 'resolve_action', actionId: target.id, actionTask: target.task } as Omit<
          ProposedChange,
          'label'
        >;
        break;
      }
      case 'update_action': {
        const target = r.action_id ? openActions.get(r.action_id) : undefined;
        if (!target) {
          drop(r, '열린 액션 목록에 없는 action_id');
          continue;
        }
        const task = nonEmpty(r.task);
        const owner = cleanPersonName(nonEmpty(r.owner));
        const due = r.due && isIsoDate(r.due) ? r.due : null;
        if (task === null && owner === null && due === null) {
          drop(r, '변경할 필드가 없음');
          continue;
        }
        change = {
          ...base,
          kind: 'update_action',
          actionId: target.id,
          actionTask: target.task,
          task,
          owner,
          ownerInferred: owner !== null ? r.owner_inferred === true : null,
          due,
        } as Omit<ProposedChange, 'label'>;
        break;
      }
      case 'update_state': {
        const newState = typeof r.new_state === 'string' ? r.new_state.trim() : '';
        if (newState === '') {
          drop(r, '새 상태 내용이 비어 있음');
          continue;
        }
        if (seenState) {
          drop(r, '현재 상태 갱신은 하나만 허용');
          continue;
        }
        seenState = true;
        change = {
          ...base,
          kind: 'update_state',
          newState,
          previousState: ctx.project?.state ?? '',
        } as Omit<ProposedChange, 'label'>;
        break;
      }
      case 'promote_to_canonical': {
        if (seenPromote) {
          drop(r, '기준 정리본 승격은 하나만 허용');
          continue;
        }
        seenPromote = true;
        change = { ...base, kind: 'promote_to_canonical', analysisId: ctx.analysisId } as Omit<ProposedChange, 'label'>;
        break;
      }
      case 'keep_as_analysis': {
        if (seenKeep) {
          drop(r, '추가 분석 보관은 하나만 허용');
          continue;
        }
        seenKeep = true;
        change = { ...base, kind: 'keep_as_analysis', analysisId: ctx.analysisId } as Omit<ProposedChange, 'label'>;
        break;
      }
      default:
        drop(r, '알 수 없는 변경 종류');
        continue;
    }
    changes.push({ ...change, label: labelForChange(change) } as ProposedChange);
  }
  return { changes, dropped, warnings };
}

const CONTEXT_KINDS: ReadonlySet<ChangeKind> = new Set<ChangeKind>([
  'add_decision',
  'add_action',
  'resolve_action',
  'update_action',
  'update_state',
]);

export function isContextChange(c: ProposedChange): boolean {
  return CONTEXT_KINDS.has(c.kind);
}

/** Builds the provenance-carrying ContextUpdate for the approved context-affecting changes; null if there are none. */
export function changesToContextUpdate(
  advice: Advice,
  approved: ProposedChange[],
  project: ProjectContext,
  now: Date,
): ContextUpdate | null {
  const ctxChanges = approved.filter(isContextChange);
  if (ctxChanges.length === 0) return null;
  const date = localDate(now);
  const idPrefix = `x-${compactDate(date)}`;
  let nextN = 1;
  const re = new RegExp(`^${idPrefix}-(\\d+)$`);
  for (const a of project.actions) {
    const m = re.exec(a.id);
    if (m) nextN = Math.max(nextN, Number(m[1]) + 1);
  }

  const update: ContextUpdate = {
    project: project.project,
    source: {
      kind: 'approved',
      meetingNote: advice.meetingNote,
      adviceId: advice.id,
      analysisId: advice.analysisId,
      changeIds: ctxChanges.map((c) => c.id),
    },
    date,
    newState: null,
    addDecisions: [],
    addActions: [],
    resolveActions: [],
    updateActions: [],
    linkMeeting: null,
  };

  for (const c of ctxChanges) {
    switch (c.kind) {
      case 'add_decision':
        update.addDecisions.push({ text: c.text, analysisId: advice.analysisId });
        break;
      case 'add_action':
        update.addActions.push(
          newAction({
            id: `${idPrefix}-${nextN++}`,
            task: c.task,
            owner: c.owner,
            ownerInferred: c.owner !== null && c.ownerInferred,
            due: c.due,
            sourceNote: advice.meetingNote,
          }),
        );
        break;
      case 'resolve_action':
        update.resolveActions.push({ id: c.actionId, evidence: c.rationale });
        break;
      case 'update_action':
        update.updateActions.push({
          id: c.actionId,
          task: c.task,
          owner: c.owner,
          ownerInferred: c.ownerInferred,
          due: c.due,
          evidence: c.rationale,
        });
        break;
      case 'update_state':
        update.newState = c.newState;
        break;
      default:
        break;
    }
  }
  return update;
}
