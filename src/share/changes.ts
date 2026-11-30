/**
 * Maps the model's flat change JSON to the ProposedChange union (invalid entries are dropped with a reason,
 * never thrown) and turns approved changes into a ContextUpdate.
 */
import type { Transcript } from '../types';
import type {
  ActionItem,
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

/** Leading "[hh:mm:ss]" markers the model copies from the rendered transcript lines. */
const TIMESTAMP_PREFIX = /\[\d{1,2}:\d{2}(?::\d{2})?\]\s*/g;
/** Ellipsis markers between quoted fragments ("A ... B"). */
const ELLIPSIS = /\s*(?:\[\s*(?:…|\.{3})\s*\]|…|\.{3,})\s*/;

/**
 * True when the quote occurs in the transcript. The model sees lines as "[hh:mm:ss] speaker: text" and often copies
 * them that way, so the timestamp marker and the "speaker:" prefix are tolerated; quotes that join several utterances
 * or elide a middle part with "…" are checked fragment by fragment. Whitespace, punctuation and case are ignored.
 */
export function verifyQuote(quote: string, transcript: Transcript | null): boolean {
  if (!transcript) return false;
  const textOnly = normalizeForCompare(transcript.utterances.map((u) => u.text).join(' '));
  const withSpeaker = normalizeForCompare(transcript.utterances.map((u) => `${u.speaker} ${u.text}`).join(' '));
  const fragments = quote
    .replace(TIMESTAMP_PREFIX, ' ')
    .split(ELLIPSIS)
    .map(normalizeForCompare)
    .filter((f) => f !== '');
  if (fragments.length === 0) return false;
  return fragments.every((f) => textOnly.includes(f) || withSpeaker.includes(f));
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

/** Compact one-line description of what a raw model entry proposed (for dropped-change messages). */
function rawSummary(r: AdviceChangeJson): string {
  const pick = [r.text, r.task, r.new_state, r.action_id].find((v) => typeof v === 'string' && v.trim() !== '');
  return typeof pick === 'string' ? preview(pick) : '';
}

/** "결정 추가 '…': 사유" — what the model proposed and exactly why validation rejected it. */
export function describeDroppedChange(d: DroppedChange): string {
  const raw = (d.raw ?? {}) as Partial<AdviceChangeJson>;
  const label = (CHANGE_KIND_LABELS as Record<string, string>)[d.kind] ?? d.kind;
  const what = rawSummary(raw as AdviceChangeJson);
  return `${label}${what !== '' ? ` "${what}"` : ''}: ${d.reason}`;
}

/** Normalises an action id the model typed ("[a-1]", "^a-1", " A-1 ") to compare with real ids. */
function idKey(id: string): string {
  return id.replace(/[\s\[\]^`'"]/g, '').toLowerCase();
}

function findOpenAction(
  r: AdviceChangeJson,
  open: ActionItem[],
): { action: ActionItem | null; reason: string } {
  const listed = open.length === 0 ? '열린 액션이 없음' : `열린 액션 id: ${open.map((a) => a.id).join(', ')}`;
  const given = typeof r.action_id === 'string' ? r.action_id.trim() : '';
  if (given !== '') {
    const key = idKey(given);
    const hit = open.find((a) => idKey(a.id) === key);
    if (hit) return { action: hit, reason: '' };
  }
  // The id was missing or wrong: fall back to a unique match on the task wording the model quoted.
  const hint = nonEmpty(r.task) ?? nonEmpty(r.text);
  if (hint) {
    const k = normalizeForCompare(hint);
    const hits = k === '' ? [] : open.filter((a) => normalizeForCompare(a.task) === k);
    if (hits.length === 1) return { action: hits[0], reason: '' };
  }
  const why = given === '' ? 'action_id가 비어 있음' : `action_id "${given}"가 열린 액션 목록에 없음`;
  return { action: null, reason: `${why} (${listed})` };
}

export function mapAdviceChanges(
  raw: AdviceChangeJson[],
  ctx: { revision: number; analysisId: string; project: ProjectContext | null; transcript: Transcript | null },
): { changes: ProposedChange[]; dropped: DroppedChange[]; warnings: string[] } {
  const changes: ProposedChange[] = [];
  const dropped: DroppedChange[] = [];
  const warnings: string[] = [];
  const openActions = (ctx.project?.actions ?? []).filter((a) => !a.done);
  const knownDecisions = new Map<string, string>(
    (ctx.project?.decisions ?? []).map((d) => [normalizeForCompare(d.text), d.date]),
  );
  const proposedDecisions = new Set<string>();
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
        // The schema is flat; a model sometimes files the decision wording under task or new_state.
        const text = nonEmpty(r.text) ?? nonEmpty(r.task) ?? nonEmpty(r.new_state);
        if (!text) {
          drop(r, '결정 내용(text)이 비어 있음');
          continue;
        }
        const key = normalizeForCompare(text);
        const prior = knownDecisions.get(key);
        if (prior !== undefined) {
          drop(r, `같은 결정이 이미 결정 로그에 있음 (${prior})`);
          continue;
        }
        if (proposedDecisions.has(key)) {
          drop(r, '같은 결정이 이 조언에 중복 제안됨');
          continue;
        }
        proposedDecisions.add(key);
        change = { ...base, kind: 'add_decision', text } as Omit<ProposedChange, 'label'>;
        break;
      }
      case 'add_action': {
        const task = nonEmpty(r.task) ?? nonEmpty(r.text);
        if (!task) {
          drop(r, '액션 내용(task)이 비어 있음');
          continue;
        }
        const same = openActions.find((a) => normalizeForCompare(a.task) === normalizeForCompare(task));
        if (same) {
          drop(r, `같은 액션이 이미 열려 있음 [${same.id}]`);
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
        const found = findOpenAction(r, openActions);
        const target = found.action;
        if (!target) {
          drop(r, found.reason);
          continue;
        }
        change = { ...base, kind: 'resolve_action', actionId: target.id, actionTask: target.task } as Omit<
          ProposedChange,
          'label'
        >;
        break;
      }
      case 'update_action': {
        const found = findOpenAction(r, openActions);
        const target = found.action;
        if (!target) {
          drop(r, found.reason);
          continue;
        }
        const task = nonEmpty(r.task);
        const owner = cleanPersonName(nonEmpty(r.owner));
        const due = r.due && isIsoDate(r.due) ? r.due : null;
        if (task === null && owner === null && due === null) {
          drop(r, `액션 [${target.id}]에 바꿀 내용(task/owner/due)이 없음`);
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
          drop(r, '새 상태 내용(new_state)이 비어 있음');
          continue;
        }
        if (seenState) {
          drop(r, '현재 상태 갱신은 한 번에 하나만 허용 (먼저 나온 제안만 유지)');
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
        if (seenPromote) continue; // a repeated promote is the same proposal, not a rejected one
        seenPromote = true;
        change = { ...base, kind: 'promote_to_canonical', analysisId: ctx.analysisId } as Omit<ProposedChange, 'label'>;
        break;
      }
      case 'keep_as_analysis': {
        if (seenKeep) continue;
        seenKeep = true;
        change = { ...base, kind: 'keep_as_analysis', analysisId: ctx.analysisId } as Omit<ProposedChange, 'label'>;
        break;
      }
      default:
        drop(r, '알 수 없는 변경 종류 "' + String(r.kind) + '"');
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
