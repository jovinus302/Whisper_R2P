import type { ActionOutcome, AssistantApplyResult } from '../../assistant/apply';
import type { AssistantAction } from '../../assistant/actions';
import type { AssistantSnapshot } from '../../assistant/snapshot';
import { UNSORTED_PROJECT } from '../../vault';
import { formatActionFields, type ChangeView } from './changeView';

const NOTE = '회의 노트';
const filed = (snap: AssistantSnapshot): string => {
  const p = snap.meeting?.project;
  return p && p !== UNSORTED_PROJECT ? ' · 프로젝트 노트' : '';
};
const cut = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}…` : s);

function view(id: string, kindLabel: string, title: string, target: string, over: Partial<ChangeView> = {}): ChangeView {
  return { id, kindLabel, title, target, before: null, after: null, pairs: [], note: null, disabledReason: null, ...over };
}

/** Maps one validated action to the card the user reviews. Pure. */
export function describeAssistantAction(a: AssistantAction, snap: AssistantSnapshot): ChangeView {
  const m = snap.meeting;
  const sum = (i: number): string => m?.summary[i]?.text ?? '';
  const dec = (i: number): string => m?.decisions[i]?.text ?? '';
  const act = (i: number) => m?.actions[i];
  const actFields = (x: { task: string | null; owner: string | null; due: string | null } | undefined): string =>
    x ? formatActionFields({ task: x.task, owner: x.owner, ownerInferred: false, due: x.due }) : '';
  const tSum = `${NOTE} › 요약`;
  const tDec = `${NOTE} › 결정사항${filed(snap)}`;
  const tAct = `${NOTE} › 액션 아이템${filed(snap)}`;

  switch (a.type) {
    case 'summary_set':
      return view(a.id, '요약 다시 쓰기', `요약 ${a.lines.length}줄`, tSum, {
        before: (m?.summary ?? []).map((x) => x.text).join('\n'),
        after: a.lines.join('\n'),
      });
    case 'summary_edit':
      return view(a.id, '요약 고치기', cut(sum(a.index), 40) || `S${a.index + 1}`, tSum, { before: sum(a.index), after: a.text });
    case 'summary_remove':
      return view(a.id, '요약 줄 빼기', cut(sum(a.index), 40) || `S${a.index + 1}`, tSum, { before: sum(a.index), note: '이 줄을 뺍니다.' });
    case 'decision_add':
      return view(a.id, '결정 추가', a.text, tDec, { after: a.text });
    case 'decision_edit':
      return view(a.id, '결정 고치기', cut(dec(a.index), 40) || `D${a.index + 1}`, tDec, { before: dec(a.index), after: a.text });
    case 'decision_remove':
      return view(a.id, '결정 빼기', cut(dec(a.index), 40) || `D${a.index + 1}`, tDec, { before: dec(a.index) });
    case 'action_add':
      return view(a.id, '할 일 추가', a.task, tAct, { after: actFields({ task: a.task, owner: a.owner, due: a.due }) });
    case 'action_edit': {
      const old = act(a.index);
      const next = {
        task: a.task ?? old?.task ?? null,
        owner: a.owner ? a.owner.set : (old?.owner ?? null),
        due: a.due ? a.due.set : (old?.due ?? null),
      };
      return view(a.id, '할 일 고치기', cut(old?.task ?? '', 40) || `A${a.index + 1}`, tAct, { before: actFields(old), after: actFields(next) });
    }
    case 'action_remove':
      return view(a.id, '할 일 빼기', cut(act(a.index)?.task ?? '', 40) || `A${a.index + 1}`, tAct, { before: actFields(act(a.index)) });
    case 'action_done':
      return view(a.id, '할 일 완료', act(a.index)?.task ?? `A${a.index + 1}`, tAct, { note: '완료로 표시합니다.' });
    case 'summary_replace':
      return view(a.id, '문구 바꾸기', cut(a.find, 40), tSum, { pairs: [{ before: a.find, after: a.replace === '' ? '(삭제)' : a.replace, badge: null }] });
    case 'title_set':
      return view(a.id, '제목 바꾸기', a.title, '회의 제목', { before: m?.title ?? null, after: a.title });
    case 'project_move': {
      const to = a.project === UNSORTED_PROJECT ? '미분류' : a.project;
      return view(a.id, '프로젝트 옮기기', to, '회의 › 프로젝트', { before: m?.project && m.project !== UNSORTED_PROJECT ? m.project : '미분류', after: to });
    }
    case 'speaker_rename': {
      const sample = m?.speakers.find((s) => s.label === a.label)?.sample ?? null;
      return view(a.id, '화자 이름', `${a.label} → ${a.name}`, '전사 · 요약 · 프로젝트 노트', { before: sample });
    }
    case 'term_fix':
      return view(a.id, '용어 고치기', `${a.wrong} → ${a.right}`, '이 회의의 전사 · 요약 · 프로젝트 노트');
    case 'glossary_add':
      return view(a.id, '용어집에 기억', a.term, '용어집', {
        after: `${a.term}${a.variant ? ` (틀린 표기: ${a.variant})` : ''}${a.category ? ` [${a.category}]` : ''}`,
      });
    case 'glossary_remove': {
      const e = snap.glossary.find((g) => g.term === a.term);
      const line = e ? `${e.term}${e.variants.length > 0 ? ` (${e.variants.join(', ')})` : ''}` : a.term;
      return view(a.id, '용어집에서 빼기', a.term, '용어집', { before: line });
    }
    case 'unsupported':
      return view(a.id, '직접 하셔야 하는 일', a.request === '' ? '요청' : a.request, '-', {
        note: a.why,
        disabledReason: '여기서 할 수 없는 일입니다.',
      });
  }
}

export function outcomeLine(o: ActionOutcome, v: ChangeView): string {
  const head = `${v.kindLabel} · ${v.title}`;
  if (o.status === 'applied') return `✓ ${head}`;
  if (o.status === 'skipped') return `– ${head}: ${o.message ?? ''}`;
  return `✗ ${head}: ${o.message ?? ''}`;
}

export function doneSummary(r: AssistantApplyResult): string {
  const n = (s: ActionOutcome['status']): number => r.outcomes.filter((o) => o.status === s).length;
  const applied = n('applied');
  if (applied === 0) return '적용된 것이 없습니다.';
  let s = `${applied}개를 적용했습니다.`;
  if (n('skipped') > 0) s += ` ${n('skipped')}개는 건너뛰었습니다.`;
  if (n('failed') > 0) s += ` ${n('failed')}개는 실패했습니다.`;
  return s;
}
