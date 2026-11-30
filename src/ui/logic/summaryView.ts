import type { MeetingActionView } from '../../app/meetingReadModel';
import type { MeetingSummary } from '../../vault';

export interface SummaryLine {
  text: string;
  speaker: string | null;
  timestamps: number[];
}

export type LineBlockId = 'summary' | 'decisions' | 'openQuestions' | 'followUps' | 'clarifications' | 'corrections';

export type SummaryBlock =
  | { kind: 'lines'; id: LineBlockId; title: string; items: SummaryLine[]; emptyText: string | null }
  | { kind: 'actions'; id: 'actions'; title: string; items: MeetingActionView[]; emptyText: string }
  | { kind: 'topics'; id: 'topics'; title: string; topics: { title: string; timestamps: number[]; points: SummaryLine[] }[] };

const plain = (text: string): SummaryLine => ({ text, speaker: null, timestamps: [] });

/** Blocks in display order. Empty optional blocks are left out; decisions, actions and open questions say 없음. */
export function summaryBlocks(s: MeetingSummary, actions: MeetingActionView[]): SummaryBlock[] {
  const out: SummaryBlock[] = [];
  const summary = s.summary.map((t) => t.trim()).filter((t) => t !== '');
  if (summary.length > 0) out.push({ kind: 'lines', id: 'summary', title: '핵심 요약', items: summary.map(plain), emptyText: null });
  out.push({
    kind: 'lines',
    id: 'decisions',
    title: '결정사항',
    items: s.decisions.map((d) => ({ text: d.text, speaker: d.decidedBy, timestamps: d.timestamps })),
    emptyText: '없음',
  });
  out.push({ kind: 'actions', id: 'actions', title: '액션 아이템', items: actions, emptyText: '없음' });
  out.push({ kind: 'lines', id: 'openQuestions', title: '미결 질문', items: s.openQuestions.map(plain), emptyText: '없음' });
  if (s.followUps.length > 0) {
    out.push({ kind: 'lines', id: 'followUps', title: '후속 / 다음 회의', items: s.followUps.map(plain), emptyText: null });
  }
  if (s.clarifications.length > 0) {
    out.push({
      kind: 'lines',
      id: 'clarifications',
      title: '해석 주의',
      items: s.clarifications.map((c) => ({ text: `"${c.notThis}"가 아니라 "${c.butThis}"`, speaker: c.speaker, timestamps: c.timestamps })),
      emptyText: null,
    });
  }
  if (s.topics.length > 0) {
    out.push({
      kind: 'topics',
      id: 'topics',
      title: '논의 내용',
      topics: s.topics.map((t) => ({
        title: t.title,
        timestamps: t.timestamps,
        points: t.points.map((p) => ({ text: p.text, speaker: p.speaker, timestamps: p.timestamps })),
      })),
    });
  }
  if (s.corrections.length > 0) {
    out.push({
      kind: 'lines',
      id: 'corrections',
      title: '전사 보정',
      items: s.corrections.map((c) => ({
        text: `"${c.heard}" → "${c.corrected}"${c.basis.trim() !== '' ? ` (${c.basis.trim()})` : ''}`,
        speaker: null,
        timestamps: [],
      })),
      emptyText: null,
    });
  }
  return out;
}

export function isOverdue(due: string | null, done: boolean, today: string): boolean {
  return due !== null && !done && due < today;
}

export function actionMeta(a: MeetingActionView, today: string): { owner: string | null; due: string | null; overdue: boolean } {
  const o = a.item.owner?.trim() ?? '';
  return {
    owner: o === '' ? null : `${o}${a.item.ownerInferred ? ' (추정)' : ''}`,
    due: a.item.due,
    overdue: isOverdue(a.item.due, a.done, today),
  };
}

/** Notice text after ticking an action: names exactly which notes were updated. */
export function actionDoneNotice(task: string, r: { meetingUpdated: boolean; projectUpdated: boolean; written: string[] }): string {
  const parts: string[] = [];
  if (r.meetingUpdated) parts.push('회의 노트');
  if (r.projectUpdated) parts.push('프로젝트 노트');
  if (r.written.some((p) => p.endsWith(' - context pack.md'))) parts.push('맥락 팩');
  const t = task.length > 40 ? `${task.slice(0, 40)}…` : task;
  return parts.length > 0 ? `완료로 표시했습니다: ${t} (${parts.join(', ')} 갱신)` : `완료로 표시했습니다: ${t}`;
}
