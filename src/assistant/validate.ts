/**
 * Every model-proposed action is re-validated here, in code, against what was actually shown (the snapshot). Nothing the
 * model says is trusted: refs must resolve, fields must pass the same checks the writers use, conflicts are resolved,
 * and names the user never typed are left unchecked (the injection guard).
 */
import { normalizeSpeakerName } from '../app/speakers';
import { compileRules, replaceTerms } from '../glossary/match';
import {
  GLOSSARY_CATEGORIES,
  termKey,
  validateGlossaryTerm,
  validateGlossaryVariant,
  type GlossaryCategory,
} from '../glossary/model';
import {
  UNSORTED_PROJECT,
  applyCorrectionsToMarkdown,
  cleanPersonName,
  normalizeForCompare,
  parseCanonicalBody,
  sanitizeFileName,
} from '../vault';
import {
  GLOBAL_ACTION_TYPES,
  type AssistantAction,
  type AssistantActionType,
  type RawAssistantAction,
  type RawAssistantReply,
} from './actions';
import { LIMITS, type AssistantSnapshot } from './snapshot';

export interface DroppedAction {
  raw: RawAssistantAction;
  reason: string;
}
export interface ValidatedAction {
  action: AssistantAction;
  defaultOn: boolean;
  warnings: string[];
}
export interface ValidatedReply {
  reply: string;
  actions: ValidatedAction[];
  dropped: DroppedAction[];
}

export const REVIEWED_WARNING = '검토 완료된 회의입니다. 적용하면 요약이 바뀝니다.';
export const BROKEN_SUMMARY_MESSAGE = '요약 형식이 깨질 수 있어 이 문구는 바꿀 수 없습니다.';
export const PROVENANCE_WARNING = '지시에 없던 이름입니다. 맞는지 확인한 뒤 승인해 주세요.';

const STRUCTURED_ONLY = new Set<AssistantActionType>([
  'summary_set',
  'summary_edit',
  'summary_remove',
  'decision_add',
  'decision_edit',
  'decision_remove',
  'action_add',
  'action_edit',
  'action_remove',
  'action_done',
]);
const SUMMARY_TOUCHING = new Set<AssistantActionType>([...STRUCTURED_ONLY, 'summary_replace']);
const REF_LETTER: Partial<Record<AssistantActionType, 'S' | 'D' | 'A'>> = {
  summary_edit: 'S',
  summary_remove: 'S',
  decision_edit: 'D',
  decision_remove: 'D',
  action_edit: 'A',
  action_remove: 'A',
  action_done: 'A',
};

/** Control characters except the line feed. */
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u0009\u000b-\u001f\u007f]/g;
const CONTROL_KEEP_NL_RE = CONTROL_RE;

class Drop extends Error {}
const drop = (reason: string): never => {
  throw new Drop(reason);
};

/** One line of plain text: no link brackets, block marks, control characters or line breaks. */
function oneLine(s: string | null): string | null {
  if (s === null) return null;
  const t = s
    .replace(CONTROL_RE, ' ')
    .replace(/\[\[|\]\]/g, '')
    .replace(/\^/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return t === '' ? null : t;
}

function isRealDate(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

function bulletless(line: string): string {
  return line.replace(/^\s*(?:[-*•]\s+|\d+[.)]\s+)/, '').trim();
}

interface Ctx {
  snap: AssistantSnapshot;
  /** Ids of project_move actions that would create a project. */
  newProject: Set<string>;
}

type Core = { action: AssistantAction; warnings: string[] };

function resolveRef(type: AssistantActionType, ref: string | null, snap: AssistantSnapshot): { index: number; actionId: string } {
  const m = snap.meeting;
  if (!m || m.format !== 'structured') return drop('요약이 자유 형식이라 항목 단위로 고칠 수 없습니다. ‘문구 바꾸기’로 다시 요청해 주세요.');
  const letter = REF_LETTER[type] as 'S' | 'D' | 'A';
  const bad = (): never => drop(`요약에 없는 항목입니다: ${ref ?? ''}`);
  if (ref === null) return bad();
  const up = ref.toUpperCase().replace(/\s+/g, '');
  const mm = /^([SDA])(\d+)$/.exec(up);
  const list = letter === 'S' ? m.summary : letter === 'D' ? m.decisions : m.actions;
  if (mm && mm[1] === letter) {
    const n = Number(mm[2]);
    if (n >= 1 && n <= list.length) {
      const a = letter === 'A' ? m.actions[n - 1] : null;
      return { index: n - 1, actionId: a ? a.id : '' };
    }
    return bad();
  }
  if (letter === 'A') {
    const i = m.actions.findIndex((a) => a.id === ref.trim());
    if (i >= 0) return { index: i, actionId: m.actions[i].id };
  }
  return bad();
}

function itemText(s: string | null, limit: number = LIMITS.item): string {
  const t = oneLine(s);
  if (t === null || t.length > limit) return drop('내용이 비었거나 너무 깁니다.');
  return t;
}

function parseOwner(raw: string | null): { set: string | null } | null {
  const t = oneLine(raw);
  if (t === null) return null;
  if (t === '없음' || t === '미정') return { set: null };
  const c = cleanPersonName(normalizeSpeakerName(t));
  if (c === null) return drop('담당자 이름을 알아볼 수 없습니다.');
  return { set: c.length > 60 ? drop('담당자 이름을 알아볼 수 없습니다.') : c };
}

function parseDue(raw: string | null): { set: string | null } | null {
  const t = oneLine(raw);
  if (t === null) return null;
  if (t === '없음') return { set: null };
  if (!isRealDate(t)) return drop('기한은 YYYY-MM-DD 형식이어야 합니다.');
  return { set: t };
}

function validateOne(raw: RawAssistantAction, id: string, ctx: Ctx): Core {
  const { snap } = ctx;
  const m = snap.meeting;
  const why = (oneLine(raw.why) ?? '').slice(0, 200);
  const warnings: string[] = [];
  const t = raw.type;

  if (STRUCTURED_ONLY.has(t) && (!m || m.format !== 'structured')) {
    return drop('요약이 자유 형식이라 항목 단위로 고칠 수 없습니다. ‘문구 바꾸기’로 다시 요청해 주세요.');
  }

  switch (t) {
    case 'summary_set': {
      const lines = (raw.text ?? '')
        .replace(CONTROL_KEEP_NL_RE, ' ')
        .replace(/\[\[|\]\]/g, '')
        .replace(/\^/g, '')
        .split(/\r?\n/)
        .map((l) => bulletless(l).replace(/\s+/g, ' ').trim())
        .filter((l) => l !== '');
      if (lines.length < 1 || lines.length > LIMITS.maxSummaryLines || lines.some((l) => l.length > LIMITS.summaryLine)) {
        return drop('요약은 1~12줄, 줄마다 300자까지입니다.');
      }
      return { action: { id, type: t, lines, why }, warnings };
    }
    case 'summary_edit': {
      const r = resolveRef(t, oneLine(raw.ref), snap);
      return { action: { id, type: t, index: r.index, text: itemText(raw.text, LIMITS.summaryLine), why }, warnings };
    }
    case 'summary_remove': {
      const r = resolveRef(t, oneLine(raw.ref), snap);
      return { action: { id, type: t, index: r.index, why }, warnings };
    }
    case 'decision_add':
      return { action: { id, type: t, text: itemText(raw.text), why }, warnings };
    case 'decision_edit': {
      const r = resolveRef(t, oneLine(raw.ref), snap);
      return { action: { id, type: t, index: r.index, text: itemText(raw.text), why }, warnings };
    }
    case 'decision_remove': {
      const r = resolveRef(t, oneLine(raw.ref), snap);
      return { action: { id, type: t, index: r.index, why }, warnings };
    }
    case 'action_add': {
      const task = itemText(raw.text);
      const owner = parseOwner(raw.owner);
      const due = parseDue(raw.due);
      return { action: { id, type: t, task, owner: owner ? owner.set : null, due: due ? due.set : null, why }, warnings };
    }
    case 'action_edit': {
      const r = resolveRef(t, oneLine(raw.ref), snap);
      const text = oneLine(raw.text);
      if (text !== null && text.length > LIMITS.item) return drop('내용이 비었거나 너무 깁니다.');
      const owner = parseOwner(raw.owner);
      const due = parseDue(raw.due);
      if (text === null && owner === null && due === null) return drop('바꿀 내용이 없습니다.');
      return { action: { id, type: t, index: r.index, actionId: r.actionId, task: text, owner, due, why }, warnings };
    }
    case 'action_remove':
    case 'action_done': {
      const r = resolveRef(t, oneLine(raw.ref), snap);
      if (t === 'action_done' && m && m.actions[r.index].done) return drop('이미 완료된 할 일입니다.');
      return { action: { id, type: t, index: r.index, actionId: r.actionId, why }, warnings };
    }
    case 'summary_replace': {
      if (!m || m.format === 'none') return drop('고칠 요약이 없습니다.');
      const find = (raw.wrong ?? '').replace(CONTROL_RE, ' ').replace(/\s+/g, ' ').trim();
      const replace = (raw.right ?? '').replace(CONTROL_RE, ' ').replace(/\[\[|\]\]/g, '').replace(/\s+/g, ' ').trim();
      if (find === '') return drop('바꿀 문구가 비었습니다.');
      if (find.length > LIMITS.item || replace.length > LIMITS.item) return drop('내용이 비었거나 너무 깁니다.');
      if (find.includes('^') || replace.includes('^')) return drop('블록 표시(^)가 들어간 문구는 바꿀 수 없습니다.');
      if (find === replace) return drop('바뀌는 내용이 없습니다.');
      const r = applyCorrectionsToMarkdown(m.canonicalMarkdown, [{ find, replace }]);
      if (r.counts[0] === 0) return drop(`요약에서 찾지 못한 문구입니다: “${find}”`);
      if (m.format === 'structured') {
        const before = parseCanonicalBody(m.canonicalMarkdown);
        const after = parseCanonicalBody(r.markdown);
        if (
          after === null ||
          (before !== null &&
            (before.decisions.length !== after.decisions.length || before.actionItems.length !== after.actionItems.length))
        ) {
          return drop(BROKEN_SUMMARY_MESSAGE);
        }
      }
      return { action: { id, type: t, find, replace, why }, warnings };
    }
    case 'title_set': {
      const collapsed = (oneLine(raw.text) ?? '').trim();
      const clean = sanitizeFileName(collapsed, 80, '');
      if (clean === '' || collapsed.length > LIMITS.title) return drop('제목이 비었거나 너무 깁니다.');
      if (m && normalizeForCompare(clean) === normalizeForCompare(m.title)) return drop('지금 제목과 같습니다.');
      return { action: { id, type: t, title: clean, why }, warnings };
    }
    case 'project_move': {
      const wanted = oneLine(raw.project) ?? '';
      if (wanted === '') return drop('프로젝트 이름이 비어 있습니다.');
      const key = normalizeForCompare(wanted);
      const cur = m?.project ?? null;
      let dest: string;
      if (key === normalizeForCompare('미분류') || key === normalizeForCompare(UNSORTED_PROJECT)) {
        dest = UNSORTED_PROJECT;
      } else {
        const existing = snap.projects.find((p) => normalizeForCompare(p) === key);
        if (existing !== undefined) dest = existing;
        else {
          dest = sanitizeFileName(wanted, 60, '');
          if (dest === '') return drop('프로젝트 이름이 비어 있습니다.');
          // The cleaned name may still match an existing project.
          const again = snap.projects.find((p) => normalizeForCompare(p) === normalizeForCompare(dest));
          if (again !== undefined) dest = again;
          else {
            ctx.newProject.add(id);
            warnings.push(`새 프로젝트 ‘${dest}’를 만듭니다.`);
          }
        }
      }
      const same = dest === UNSORTED_PROJECT ? cur === null : cur !== null && normalizeForCompare(cur) === normalizeForCompare(dest);
      if (same) return drop('이미 이 프로젝트에 있습니다.');
      return { action: { id, type: t, project: dest, why }, warnings };
    }
    case 'speaker_rename': {
      const ref = oneLine(raw.ref) ?? '';
      const sp = m?.speakers.find((s) => s.label === ref) ?? m?.speakers.find((s) => normalizeForCompare(s.label) === normalizeForCompare(ref));
      if (!sp) return drop(`전사에 없는 화자입니다: ${ref}`);
      const name = normalizeSpeakerName(oneLine(raw.text) ?? '');
      if (name === '' || name === sp.label) return drop('바꿀 이름이 없습니다.');
      if (name.length > 60) return drop('바꿀 이름이 없습니다.');
      return { action: { id, type: t, label: sp.label, name, why }, warnings };
    }
    case 'term_fix': {
      const wrong = oneLine(raw.wrong);
      const right = oneLine(raw.right);
      if (wrong === null || right === null) return drop('틀린 표기와 바른 표기가 모두 있어야 합니다.');
      const msg = validateGlossaryTerm(right) ?? validateGlossaryVariant(wrong, right);
      if (msg) return drop(msg);
      return { action: { id, type: t, wrong, right, why }, warnings };
    }
    case 'glossary_add': {
      const term = oneLine(raw.right);
      if (term === null) return drop(validateGlossaryTerm('') ?? '바른 표기를 입력해 주세요.');
      const tm = validateGlossaryTerm(term);
      if (tm) return drop(tm);
      const variant = oneLine(raw.wrong);
      if (variant !== null) {
        const vm = validateGlossaryVariant(variant, term);
        if (vm) return drop(vm);
      }
      const rawCat = oneLine(raw.category);
      const category: GlossaryCategory | null =
        rawCat !== null && (GLOSSARY_CATEGORIES as readonly string[]).includes(rawCat) ? (rawCat as GlossaryCategory) : null;
      const have = snap.glossary.find((e) => termKey(e.term) === termKey(term));
      if (have && (variant === null || have.variants.some((v) => termKey(v) === termKey(variant)))) return drop('용어집에 이미 있습니다.');
      return { action: { id, type: t, term, variant, category, why }, warnings };
    }
    case 'glossary_remove': {
      const term = oneLine(raw.right);
      if (term === null || !snap.glossary.some((e) => termKey(e.term) === termKey(term))) {
        return drop(`용어집에 없는 용어입니다: ${term ?? ''}`);
      }
      const have = snap.glossary.find((e) => termKey(e.term) === termKey(term));
      return { action: { id, type: t, term: have ? have.term : term, why }, warnings };
    }
    case 'unsupported': {
      const request = (oneLine(raw.text) ?? '').slice(0, 200);
      return { action: { id, type: t, request, why }, warnings };
    }
    default:
      return drop('지원하지 않는 동작입니다.');
  }
}

/** Key of the item an action edits, or null. */
function refKey(a: AssistantAction): string | null {
  switch (a.type) {
    case 'summary_edit':
    case 'summary_remove':
      return `S${a.index}`;
    case 'decision_edit':
    case 'decision_remove':
      return `D${a.index}`;
    case 'action_edit':
    case 'action_remove':
    case 'action_done':
      return `A${a.index}`;
    default:
      return null;
  }
}

const isStrong = (a: AssistantAction): boolean =>
  a.type === 'summary_remove' || a.type === 'decision_remove' || a.type === 'action_remove' || a.type === 'action_done';

function dupKey(a: AssistantAction): string | null {
  switch (a.type) {
    case 'speaker_rename':
      return `sp:${a.label}`;
    case 'term_fix':
      return `fix:${normalizeForCompare(a.wrong)}>${normalizeForCompare(a.right)}`;
    case 'glossary_add':
      return `ga:${termKey(a.term)}|${a.variant === null ? '' : termKey(a.variant)}`;
    case 'glossary_remove':
      return `gr:${termKey(a.term)}`;
    default:
      return null;
  }
}

/**
 * True when `key` appears in ONE instruction as a whole word (same Korean particle and ASCII boundaries as the glossary
 * matcher). Keys the matcher cannot take (one character) must be a whitespace-delimited token.
 */
function wordTyped(key: string, instructions: string[]): boolean {
  const k = key.normalize('NFC').trim();
  if (k === '') return false;
  const c = compileRules([{ wrong: k, right: '\u0001' }]);
  if (c.rules.length > 0) return instructions.some((s) => replaceTerms(s, c, 'plain').count > 0);
  return instructions.some((s) => s.normalize('NFC').split(/\s+/).includes(k));
}

export function validateReply(raw: RawAssistantReply, snap: AssistantSnapshot, instructions: string[]): ValidatedReply {
  const ctx: Ctx = { snap, newProject: new Set() };
  const reply = (raw.reply ?? '').replace(CONTROL_KEEP_NL_RE, ' ').trim().slice(0, 1500);
  const dropped: DroppedAction[] = [];
  let kept: { raw: RawAssistantAction; core: Core }[] = [];

  (raw.actions ?? []).forEach((r, i) => {
    const id = `x${i + 1}`;
    if (i >= LIMITS.maxActions) {
      dropped.push({ raw: r, reason: '한 번에 20개까지만 처리합니다.' });
      return;
    }
    if (snap.scope === 'global' && !GLOBAL_ACTION_TYPES.includes(r.type)) {
      dropped.push({ raw: r, reason: '여기서는 용어집만 고칠 수 있습니다. 회의 화면에서 다시 말해 주세요.' });
      return;
    }
    try {
      kept.push({ raw: r, core: validateOne(r, id, ctx) });
    } catch (e) {
      if (e instanceof Drop) dropped.push({ raw: r, reason: e.message });
      else throw e;
    }
  });

  // ---- conflicts (the later one is dropped; a remove / done beats an edit)
  const drops = new Map<string, string>();
  const hasSet = kept.some((k) => k.core.action.type === 'summary_set');
  if (hasSet) {
    for (const k of kept) {
      const t = k.core.action.type;
      if (t === 'summary_edit' || t === 'summary_remove') drops.set(k.core.action.id, '요약 전체를 다시 쓰므로 줄 단위 수정은 뺐습니다.');
    }
  }
  const byRef = new Map<string, { raw: RawAssistantAction; core: Core }[]>();
  for (const k of kept) {
    if (drops.has(k.core.action.id)) continue;
    const key = refKey(k.core.action);
    if (key === null) continue;
    byRef.set(key, [...(byRef.get(key) ?? []), k]);
  }
  for (const group of byRef.values()) {
    if (group.length < 2) continue;
    const winner = group.find((g) => isStrong(g.core.action)) ?? group[0];
    for (const g of group) if (g !== winner) drops.set(g.core.action.id, '같은 항목을 두 번 고치려 했습니다.');
  }
  const seenKind = new Set<string>();
  const seenDup = new Set<string>();
  for (const k of kept) {
    const a = k.core.action;
    if (drops.has(a.id)) continue;
    if (a.type === 'title_set' || a.type === 'project_move' || a.type === 'summary_set') {
      if (seenKind.has(a.type)) drops.set(a.id, '같은 종류는 하나만 적용합니다.');
      seenKind.add(a.type);
    }
    const dk = dupKey(a);
    if (dk !== null) {
      if (seenDup.has(dk)) drops.set(a.id, '같은 내용이 중복되었습니다.');
      seenDup.add(dk);
    }
  }
  const remaining: typeof kept = [];
  for (const k of kept) {
    const why = drops.get(k.core.action.id);
    if (why !== undefined) dropped.push({ raw: k.raw, reason: why });
    else remaining.push(k);
  }
  kept = remaining;

  // ---- provenance (never drops, only unchecks) and the reviewed warning
  const typed = (key: string): boolean => wordTyped(key, instructions);
  const actions: ValidatedAction[] = kept.map(({ core }) => {
    const a = core.action;
    const warnings = [...core.warnings];
    let keys: string[] = [];
    switch (a.type) {
      case 'glossary_add':
        keys = a.variant !== null ? [a.term, a.variant] : [a.term];
        break;
      case 'glossary_remove':
        keys = [a.term];
        break;
      case 'term_fix':
        keys = [a.wrong, a.right];
        break;
      case 'speaker_rename':
        keys = [a.name];
        break;
      case 'project_move':
        keys = [a.project];
        break;
      default:
        break;
    }
    let defaultOn = a.type !== 'unsupported';
    if (keys.some((k) => !typed(k))) {
      defaultOn = false;
      warnings.push(PROVENANCE_WARNING);
    }
    if (snap.meeting?.reviewed && SUMMARY_TOUCHING.has(a.type)) warnings.push(REVIEWED_WARNING);
    return { action: a, defaultOn, warnings };
  });

  return { reply, actions, dropped };
}
