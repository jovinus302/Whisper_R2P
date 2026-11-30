import { PROJECT_HEADINGS } from '../../context';
import { isContextChange } from '../../share';
import { CHANGE_KIND_LABELS, UNSORTED_PROJECT, type ProposedChange } from '../../vault';

export interface LiveProject {
  state: string | null;
  openActions: { id: string; task: string; owner: string | null; ownerInferred?: boolean; due: string | null }[];
}

export interface ChangeView {
  id: string;
  kindLabel: string;
  title: string;
  /** Where it lands, e.g. '프로젝트 노트 › 결정 로그'. */
  target: string;
  before: string | null;
  after: string | null;
  /** correct_summary: one find -> replace pair per correction. */
  pairs: { before: string; after: string; badge: string | null }[];
  note: string | null;
  disabledReason: string | null;
}

export function formatActionFields(f: { task: string | null; owner: string | null; ownerInferred: boolean | null; due: string | null }): string {
  const tail: string[] = [];
  if (f.owner) tail.push(`담당 ${f.owner}${f.ownerInferred ? ' (추정)' : ''}`);
  if (f.due) tail.push(`기한 ${f.due}`);
  const task = f.task ?? '';
  if (task === '') return tail.join(' · ');
  return tail.length > 0 ? `${task} — ${tail.join(' · ')}` : task;
}

const NO_PROJECT = '미분류 회의라 프로젝트 노트에 반영할 수 없습니다.';
const GONE_ACTION = '이미 완료됐거나 프로젝트 노트에서 찾을 수 없는 액션입니다.';

export function describeChange(c: ProposedChange, project: string | null, live?: LiveProject | null): ChangeView {
  const proj = project !== null && project !== UNSORTED_PROJECT ? project : null;
  const where = (h: string): string => `${proj ?? '프로젝트'} › ${h}`;
  const v: ChangeView = {
    id: c.id,
    kindLabel: CHANGE_KIND_LABELS[c.kind],
    title: c.label,
    target: '',
    before: null,
    after: null,
    pairs: [],
    note: null,
    disabledReason: isContextChange(c) && proj === null ? NO_PROJECT : null,
  };
  const liveAction = (id: string) => live?.openActions.find((a) => a.id === id) ?? null;
  switch (c.kind) {
    case 'add_decision':
      v.target = where(PROJECT_HEADINGS.decisions);
      v.after = c.text;
      break;
    case 'add_action':
      v.target = where(PROJECT_HEADINGS.actions);
      v.after = formatActionFields(c);
      if (c.ownerInferred && c.owner) v.note = '담당자는 AI가 추정했습니다.';
      break;
    case 'resolve_action': {
      v.target = where(PROJECT_HEADINGS.actions);
      const a = liveAction(c.actionId);
      v.before = a ? formatActionFields({ task: a.task, owner: a.owner, ownerInferred: a.ownerInferred ?? false, due: a.due }) : c.actionTask;
      v.after = '완료 처리';
      if (live && !a && v.disabledReason === null) v.disabledReason = GONE_ACTION;
      break;
    }
    case 'update_action': {
      v.target = where(PROJECT_HEADINGS.actions);
      const a = liveAction(c.actionId);
      v.before = a ? formatActionFields({ task: a.task, owner: a.owner, ownerInferred: a.ownerInferred ?? false, due: a.due }) : c.actionTask;
      const parts = [c.task, c.owner ? `담당 ${c.owner}${c.ownerInferred ? ' (추정)' : ''}` : null, c.due ? `기한 ${c.due}` : null].filter(
        (x): x is string => x !== null && x !== '',
      );
      v.after = parts.join(' · ');
      if (live && !a && v.disabledReason === null) v.disabledReason = GONE_ACTION;
      break;
    }
    case 'update_state': {
      v.target = where(PROJECT_HEADINGS.state);
      const now = live?.state ?? null;
      v.before = now !== null ? now : c.previousState;
      v.after = c.newState;
      v.note = "이전 상태는 '이전 상태' 기록에 남습니다.";
      if (now !== null && now.trim() !== c.previousState.trim()) {
        v.note = '조언을 받은 뒤 현재 상태가 바뀌었습니다. 반영하면 지금 내용이 이전 상태로 옮겨집니다.';
      }
      break;
    }
    case 'promote_to_canonical':
      v.target = '회의 노트 › 정리본';
      v.after = `추가 분석 ${c.analysisId}의 내용으로 바꿈`;
      v.note = "기존 정리본은 '이전 기록'에 보관됩니다.";
      break;
    case 'correct_summary':
      v.target = '회의 노트 › 정리본';
      v.pairs = c.corrections.map((x) => ({ before: x.find, after: x.replace, badge: x.occurrences > 1 ? `${x.occurrences}곳` : null }));
      break;
    case 'keep_as_analysis':
      v.target = '회의 노트 › 추가 분석';
      v.after = '이미 저장됨 (변경 없음)';
      break;
  }
  return v;
}
